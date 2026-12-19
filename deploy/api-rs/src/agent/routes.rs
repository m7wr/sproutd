//! The record verbs (AGENT.md section 2): `/v1/apps/<id>`, `/v1/modules/<sha256>`, `/v1/snapshot`, `/v1/reconcile`.

use super::stage::is_abi_tag;
use super::{error_text, valid_app_id, Pass};
use crate::assets::{self, MAX_BLOB_BYTES, MAX_MANIFEST_BYTES, MAX_MISSING_LISTED, MAX_MISSING_QUERY};
use crate::body::Body;
use crate::error::{Error, Result};
use crate::modules::{valid_sha256, PRUNE_GRACE};
use crate::record::{self, AppRecord, MAX_SAFE};
use crate::store::{Fence, Row, Store};
use crate::util::{query_get, sha256_hex};
use crate::{http_error, json_response, parse_list, seal, str_of, Adapter, Ctx, MAX_MODULE_BYTES};
use hyper::Response;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

/// What `store_and_apply` did with a record.
pub(crate) enum Stored {
    /// Same generation, same bytes: nothing ran.
    Unchanged(Box<Row>),
    Applied(super::apply::Applied),
}

/// A record is a few KiB; anything near this is not one.
const MAX_RECORD_BYTES: usize = 1024 * 1024;

fn invalid(message: &str, path: &str) -> Error {
    let mut extra = Map::new();
    extra.insert("reason".into(), "invalid".into());
    extra.insert("path".into(), path.into());
    Error::Http { status: 400, message: message.into(), extra }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unchanged(row: &Row) -> Response<Body> {
    json_response(200, &json!({ "id": row.app_id, "record_generation": row.record_generation, "state": row.state, "unchanged": true }))
}

impl Adapter {
    /// The agent's routes, or None for a path that is not one of them (the caller answers 404).
    pub(crate) async fn agent_route(&self, ctx: &mut Ctx) -> Option<Result<Response<Body>>> {
        let path = ctx.path.clone();
        let method = ctx.method.as_str().to_string();
        if let Some(id) = path.strip_prefix("/v1/apps/") {
            if id.contains('/') {
                return self.data_route(ctx, id).await;
            }
            if !valid_app_id(id) {
                return None;
            }
            return Some(match method.as_str() {
                "PUT" => self.put_app(ctx, id).await,
                "GET" => self.get_app(id),
                "DELETE" => self.delete_app(ctx, id).await,
                _ => return None,
            });
        }
        if let Some(sha) = path.strip_prefix("/v1/modules/") {
            if !valid_sha256(sha) {
                return None;
            }
            return Some(match method.as_str() {
                "PUT" => self.put_module(ctx, sha).await,
                "HEAD" if self.agent.modules.exists(sha) => Ok(Response::new(Body::Full(None))),
                _ => return None,
            });
        }
        if let Some(rest) = path.strip_prefix("/v1/assets/") {
            return self.asset_route(ctx, rest, &method).await;
        }
        match (method.as_str(), path.as_str()) {
            ("GET", "/v1/snapshot") => Some(self.snapshot().await),
            ("POST", "/v1/stage") => Some(self.stage_route(ctx).await),
            ("POST", "/v1/reconcile") => Some(self.reconcile(Pass::Requested).await.map(|r| json_response(200, &r.to_json()))),
            _ => None,
        }
    }

    /// This host's id: configured, else the one kept in `records.sqlite`.
    pub(crate) fn host_id(&self) -> Result<String> {
        match &self.config.host_id {
            Some(id) => Ok(id.clone()),
            None => self.agent.store()?.host_id(),
        }
    }

    /// Open the record's sealed secrets and render them as the secrets file sproutd reads: a v1 box with the host's X25519 key, a v2 box
    /// with the KEK of its epoch, bound to this host, the app and the record generation (seal.rs). None when the record has no secrets
    /// (or an empty object). The plaintext lives only inside this call.
    pub(crate) fn open_secrets(&self, record: &AppRecord) -> Result<Option<String>> {
        let Some(sealed) = &record.secrets else { return Ok(None) };
        let opened = match seal::sealed_version(&sealed.sealed) {
            Ok(1) => seal::unseal(self.agent.key()?, &record.app_id, &sealed.sealed),
            Ok(_) => {
                let host = self.host_id()?;
                let ctx = seal::Context { host: &host, app: &record.app_id, name: "secrets", generation: record.record_generation };
                seal::open_v2(&self.agent.keks()?, &ctx, &sealed.sealed)
            }
            Err(e) => Err(e),
        };
        let plain = opened.map_err(|e| match e {
            seal::SealError::NoKey => {
                Error::reason(422, "secrets are sealed under a host key that is not installed on this host", "secrets")
            }
            _ => Error::reason(422, "secrets cannot be decrypted", "secrets"),
        })?;
        let values = match serde_json::from_slice::<Value>(&plain) {
            Ok(v @ Value::Object(_)) => v,
            _ => return Err(Error::reason(422, "secrets are not a JSON object", "secrets")),
        };
        Self::prepare_secrets(Some(&values))
    }

    /// Record a failed apply and turn the error into its reply: the adapter's own status and body, plus what the
    /// record's state now is. `after_activation`'s `state` (rolled-back or deployed) is reported as `activation`, since
    /// `state` here is the record's.
    pub(crate) fn apply_failed(&self, store: &Store, record: &AppRecord, error: Error, method: &str, path: &str) -> Error {
        if let Err(e) = store.mark_failed(&record.app_id, &error_text(&error)) {
            eprintln!("adapter: {method} {path}: {}", error_text(&e));
        }
        self.sync_edge(store);
        let mut more = Map::new();
        more.insert("reason".into(), "apply-failed".into());
        more.insert("state".into(), "failed".into());
        more.insert("record_generation".into(), record.record_generation.into());
        match http_error(error, method, path) {
            Error::Http { status, message, mut extra } => {
                if let Some(activation) = extra.remove("state") {
                    more.insert("activation".into(), activation);
                }
                more.extend(extra);
                Error::Http { status, message, extra: more }
            }
            other => other,
        }
    }

    async fn put_app(&self, ctx: &mut Ctx, id: &str) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        if body.len() > MAX_RECORD_BYTES {
            return Err(Error::http(413, format!("record must be at most {MAX_RECORD_BYTES} bytes")));
        }
        let value: Value = serde_json::from_slice(&body).map_err(|_| invalid("body is not JSON", ""))?;
        let record = record::validate(&value).map_err(|e| invalid(&e.message, &e.path))?;
        if record.app_id != id {
            return Err(invalid("does not match the path", "app_id"));
        }
        // The canonical bytes: the typed record re-serialised, so key order is fixed and unmanaged limits are gone.
        let text = serde_json::to_string(&record)?;
        let sha = sha256_hex(text.as_bytes());
        let path = ctx.path.clone();
        // The checks run under the app's lock too, so two PUTs of one app cannot both pass fencing and then apply out of order.
        let stored = self.serialized(id, self.store_and_apply(&record, &text, &sha, "PUT", &path)).await?;
        Ok(match stored {
            Stored::Unchanged(row) => unchanged(&row),
            Stored::Applied(done) => {
                let mut body = json!({ "id": id, "record_generation": record.record_generation, "state": "applied", "vid": record.module.vid,
                                       "created": done.created, "actions": done.actions });
                // The record's module is the one sproutd rolled back: it was not deployed, the app runs the version before it (design 023).
                if let Some(at) = done.rolled_back {
                    body["rolled_back"] = json!({ "vid": record.module.vid, "at": at });
                }
                json_response(200, &body)
            }
        })
    }

    /// Steps 2 to 4 of PUT, for the caller that holds the app's lock: fence, check the module and the asset manifest are stored, open the secrets, store the
    /// record as desired and apply it. The record pull (pull/) applies a desired state through the same door, so the two cannot disagree about what a record means.
    pub(crate) async fn store_and_apply(&self, record: &AppRecord, text: &str, sha: &str, method: &str, path: &str) -> Result<Stored> {
        let store = self.agent.store()?;
        let host_id = self.host_id()?;
        // A record stored before `assets_manifest_ref` (or `module_variants`) existed has no such key in its text: the same record, so not a conflict.
        let legacy = legacy_shas(record)?;
        let shas: Vec<&str> = std::iter::once(sha).chain(legacy.iter().map(String::as_str)).collect();
        if let Fence::Unchanged(row) = store.fence(record, &shas, &host_id)? {
            return Ok(Stored::Unchanged(row));
        }
        if !self.agent.modules.exists(&record.module.sha256) {
            return Err(Error::reason(409, "module is not stored", "module-missing")
                .with_extra(Map::from_iter([("sha256".to_string(), Value::from(record.module.sha256.clone()))])));
        }
        if let Some(manifest) = record.assets_manifest_ref.as_deref().and_then(|r| r.strip_prefix("assets/")) {
            if !self.agent.assets.touch_manifest(manifest) {
                return Err(Error::reason(409, "asset manifest is not stored", "assets-missing")
                    .with_extra(Map::from_iter([("manifest".to_string(), Value::from(manifest))])));
            }
        }
        let secrets = self.open_secrets(record)?;
        if let Fence::Unchanged(row) = store.accept(record, text, sha, &host_id)? {
            return Ok(Stored::Unchanged(row));
        }
        match self.apply_record(store, record, secrets.as_deref(), true, true).await {
            Ok(done) => Ok(Stored::Applied(done)),
            Err(error) => Err(self.apply_failed(store, record, error, method, path)),
        }
    }

    fn get_app(&self, id: &str) -> Result<Response<Body>> {
        let Some(row) = self.agent.store()?.get(id)? else {
            return Err(Error::reason(404, "unknown app", "unknown-app"));
        };
        let record = match &row.record {
            Some(text) => serde_json::from_str(text)?,
            None => Value::Null,
        };
        Ok(json_response(
            200,
            &json!({
                "id": row.app_id, "owner": row.owner, "project": row.project, "record_generation": row.record_generation,
                "placement_generation": row.placement_generation, "applied_generation": row.applied_generation,
                "state": row.state, "error": row.error, "attempts": row.attempts, "next_attempt_at": row.next_attempt_at,
                "received_at": row.received_at, "applied_at": row.applied_at, "deleted": row.deleted, "record": record,
            }),
        ))
    }

    async fn delete_app(&self, ctx: &mut Ctx, id: &str) -> Result<Response<Body>> {
        let generation = query_get(&ctx.query, "record_generation")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|g| *g <= MAX_SAFE as u64)
            .ok_or_else(|| Error::http(400, "record_generation is required"))?;
        let purge = query_get(&ctx.query, "purge").as_deref() == Some("1");
        let body = self.serialized(id, self.delete_stored(id, generation, purge)).await?;
        Ok(json_response(200, &body))
    }

    /// The delete itself, for the caller that holds the app's lock: the reply body of `DELETE`. The record pull applies the control plane's deletions through it, never with `purge`.
    pub(crate) async fn delete_stored(&self, id: &str, generation: u64, purge: bool) -> Result<Value> {
        {
            let store = self.agent.store()?;
            match store.get(id)? {
                None => {
                    // A tombstone even so: a PUT below this generation still on its way is stale when it lands. A purge still runs: sproutd's
                    // purge of an app it does not have is a harmless no-op, and it clears whatever a plain delete of an earlier row left.
                    let purged = purge && self.app_line(id).await?.is_none() && {
                        self.remove_app_files(id)?;
                        self.purge_removed(id).await?
                    };
                    store.tombstone(id, generation)?;
                    let mut body = json!({ "id": id, "removed": false });
                    if purge {
                        body["purged"] = purged.into();
                    }
                    return Ok(body);
                }
                Some(row) if generation < row.record_generation => {
                    return Err(Error::reason(409, "stale record", "stale")
                        .with_extra(Map::from_iter([("current_generation".to_string(), Value::from(row.record_generation))])));
                }
                Some(_) => {}
            }
            let exists = self.app_line(id).await?.is_some();
            if exists {
                self.admin.ok(&["remove", id]).await?;
            }
            self.remove_app_files(id)?;
            // Purge whether or not sproutd still had the app: a delete that was plain the first time, or whose purge failed, is retried with
            // `purge=1` and must still erase the data (the app is removed by now, which is what the purge verb requires).
            let purged = purge && self.purge_removed(id).await?;
            store.tombstone(id, generation)?;
            self.prune_modules(store);
            self.sync_edge(store);
            Ok(json!({ "id": id, "removed": exists, "purged": purged }))
        }
    }

    /// `purge` an app sproutd no longer has: its state directory, spool, logs and stored versions (sproutd's purge verb deletes what is left of
    /// a removed id and is a no-op for one it never saw). The caller holds the app's lock and has removed the app.
    /// A host with no state directory holds no app data, so sproutd's "no state directory" refusal is not a failure: the answer is `false`.
    pub(crate) async fn purge_removed(&self, id: &str) -> Result<bool> {
        match self.admin.ok(&["purge", id]).await {
            Ok(_) => Ok(true),
            Err(Error::Http { status: 409, message, .. }) if message == "no state directory" => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Drop modules no live record names (best effort: a failure here leaves files for the next prune).
    pub(crate) fn prune_modules(&self, store: &Store) {
        let pruned = store.referenced_modules().and_then(|keep| self.agent.modules.prune(&keep, PRUNE_GRACE));
        if let Err(e) = pruned {
            eprintln!("adapter: prune modules: {}", error_text(&e));
        }
    }

    async fn put_module(&self, ctx: &mut Ctx, sha: &str) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        if body.is_empty() || body.len() > MAX_MODULE_BYTES {
            return Err(Error::http(413, format!("module must be 1 byte to {MAX_MODULE_BYTES} bytes")));
        }
        if !body.starts_with(&[0x7f, 0x45, 0x4c, 0x46]) {
            return Err(Error::http(400, "module is not an ELF shared object"));
        }
        let actual = sha256_hex(&body);
        if actual != sha {
            return Err(Error::reason(400, &format!("module is {actual}, caller named {sha}"), "digest-mismatch"));
        }
        let stored = self.agent.modules.put(sha, &body)?;
        Ok(json_response(200, &json!({ "sha256": sha, "vid": &sha[..16], "stored": stored })))
    }

    /// `POST /v1/stage` {"abi": "<8 hex>", "dry_run": bool}: see stage.rs.
    async fn stage_route(&self, ctx: &mut Ctx) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        let value: Value = serde_json::from_slice(&body).map_err(|_| invalid("body is not JSON", ""))?;
        let abi = value.get("abi").and_then(Value::as_str).filter(|a| is_abi_tag(a));
        let Some(abi) = abi else { return Err(invalid("abi must be 8 lowercase hex digits", "abi")) };
        let dry_run = value.get("dry_run").and_then(Value::as_bool).unwrap_or(false);
        Ok(json_response(200, &self.stage_all(abi, dry_run).await?))
    }

    /// What this host can open and what it stores (seal.rs, v2): the versions, the fingerprint of each KEK it holds by epoch
    /// (never the key), and how many stored records carry a v1 and a v2 box. The Cloud sends v2 to a host only after it reports the fingerprint it expects.
    /// A damaged key file is reported as no keys and `kek_error`; it never fails the snapshot.
    fn seal_report(&self, rows: &[Row]) -> Value {
        let (keks, kek_error) = match self.agent.keks() {
            Ok(k) => (k, false),
            Err(e) => {
                eprintln!("adapter: {}", error_text(&e));
                (Default::default(), true)
            }
        };
        let (mut v1, mut v2) = (0u64, 0u64);
        for row in rows.iter().filter(|r| !r.deleted) {
            let sealed = row
                .record
                .as_deref()
                .and_then(|t| serde_json::from_str::<Value>(t).ok())
                .and_then(|v| v["secrets"]["sealed"].as_str().map(String::from));
            match sealed.as_deref().map(seal::sealed_version) {
                Some(Ok(1)) => v1 += 1,
                Some(Ok(_)) => v2 += 1,
                _ => {}
            }
        }
        let fps: Map<String, Value> = keks.iter().map(|(epoch, kek)| (epoch.to_string(), seal::kek_fingerprint(kek).into())).collect();
        let mut report = json!({ "versions": if keks.is_empty() { json!([1]) } else { json!([1, 2]) }, "kek_fps": fps, "stored": { "v1": v1, "v2": v2 } });
        if kek_error {
            report["kek_error"] = true.into();
        }
        report
    }

    async fn snapshot(&self) -> Result<Response<Body>> {
        let store = self.agent.store()?;
        let host_id = self.host_id()?;
        let public = hex(&seal::public_key(self.agent.key()?));
        let rows = store.rows()?;
        let seal_report = self.seal_report(&rows);
        let stats = self.agent.assets.stats();
        let records: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({ "app_id": r.app_id, "owner": r.owner, "record_generation": r.record_generation,
                        "applied_generation": r.applied_generation, "state": r.state, "deleted": r.deleted })
            })
            .collect();
        let known: HashSet<&str> = rows.iter().map(|r| r.app_id.as_str()).collect();
        // The snapshot never fails because sproutd is down: it says so instead.
        let (orphans, sproutd) = match self.admin.command(&["list"]).await {
            Ok(lines) => {
                let apps = parse_list(&lines);
                let orphans: Vec<String> =
                    apps.iter().filter_map(|a| str_of(a, "id")).filter(|id| !known.contains(id)).map(String::from).collect();
                let mut sproutd = json!({ "apps": apps.len() });
                // The ABI of the generation the daemon runs, when it says (plan 002b).
                if let Some(abi) = self.host_abi().await.ok().flatten() {
                    sproutd["abi"] = abi.into();
                }
                (orphans, sproutd)
            }
            Err(e) => match http_error(e, "GET", "/v1/snapshot") {
                Error::Http { message, .. } => (Vec::new(), json!({ "error": message })),
                _ => (Vec::new(), json!({ "error": "adapter failure" })),
            },
        };
        Ok(json_response(
            200,
            &json!({ "host_id": host_id, "secrets_public_key": public, "records": records, "orphans": orphans, "sproutd": sproutd, "seal": seal_report,
                    "assets": { "manifests": stats.manifests, "blobs": stats.blobs, "bytes": stats.bytes, "views": stats.views } }),
        ))
    }
}

/// The digests the canonical text of `record` had before `module_variants` and `assets_manifest_ref` were written: without the keys that were not there
/// (a key is left out of the old text only while it carries nothing).
fn legacy_shas(record: &AppRecord) -> Result<Vec<String>> {
    let mut out = Vec::new();
    let no_variants = record.module_variants.is_empty();
    let no_assets = record.assets_manifest_ref.is_none();
    for (drop_variants, drop_assets) in [(true, false), (false, true), (true, true)] {
        if (drop_variants && !no_variants) || (drop_assets && !no_assets) {
            continue;
        }
        let mut value = serde_json::to_value(record)?;
        if let Some(map) = value.as_object_mut() {
            if drop_variants {
                map.remove("module_variants");
            }
            if drop_assets {
                map.remove("assets_manifest_ref");
            }
        }
        out.push(sha256_hex(serde_json::to_string(&value)?.as_bytes()));
    }
    Ok(out)
}

impl Adapter {
    /// `/v1/assets/...`: `rest` is the path after the prefix. None for anything that is not one of the routes.
    async fn asset_route(&self, ctx: &mut Ctx, rest: &str, method: &str) -> Option<Result<Response<Body>>> {
        let store = &self.agent.assets;
        if let Some(sha) = rest.strip_prefix("blobs/").filter(|s| valid_sha256(s)) {
            return Some(match method {
                "PUT" => self.put_blob(ctx, sha).await,
                "HEAD" if store.has_blob(sha) => Ok(Response::new(Body::Full(None))),
                _ => return None,
            });
        }
        if let Some(sha) = rest.strip_prefix("manifests/").filter(|s| valid_sha256(s)) {
            return Some(match method {
                "PUT" => self.put_manifest(ctx, sha).await,
                "HEAD" if store.touch_manifest(sha) => Ok(Response::new(Body::Full(None))),
                _ => return None,
            });
        }
        match (method, rest) {
            ("POST", "missing") => Some(self.missing_assets(ctx).await),
            _ => None,
        }
    }

    async fn put_blob(&self, ctx: &mut Ctx, sha: &str) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        if body.len() > MAX_BLOB_BYTES {
            return Err(Error::http(413, format!("blob must be at most {MAX_BLOB_BYTES} bytes")));
        }
        let actual = sha256_hex(&body);
        if actual != sha {
            return Err(Error::reason(400, "digest mismatch", "digest-mismatch")
                .with_extra(Map::from_iter([("actual".to_string(), Value::from(actual))])));
        }
        let stored = self.agent.assets.put_blob(sha, &body)?;
        Ok(json_response(200, &json!({ "sha256": sha, "size": body.len(), "stored": stored })))
    }

    async fn put_manifest(&self, ctx: &mut Ctx, sha: &str) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        if body.is_empty() || body.len() > MAX_MANIFEST_BYTES {
            return Err(Error::http(413, format!("manifest must be 1 byte to {MAX_MANIFEST_BYTES} bytes")));
        }
        let actual = sha256_hex(&body);
        if actual != sha {
            return Err(Error::reason(400, "digest mismatch", "digest-mismatch")
                .with_extra(Map::from_iter([("actual".to_string(), Value::from(actual))])));
        }
        let parsed = assets::parse_manifest(&body).map_err(|e| invalid(&e.message, &e.path))?;
        let missing = self.agent.assets.missing(&parsed.hashes);
        if !missing.is_empty() {
            let listed: Vec<&String> = missing.iter().take(MAX_MISSING_LISTED).collect();
            return Err(Error::reason(409, "blobs missing", "assets-missing").with_extra(Map::from_iter([
                ("missing".to_string(), json!(listed)),
                ("missing_count".to_string(), json!(missing.len())),
            ])));
        }
        let stored = self.agent.assets.put_manifest(sha, &body)?;
        Ok(json_response(
            200,
            &json!({ "sha256": sha, "ref": format!("assets/{sha}"), "files": parsed.files, "bytes": parsed.bytes, "stored": stored }),
        ))
    }

    /// `POST /v1/assets/missing` `{"sha256": [...]}`: which of these blobs the store lacks.
    async fn missing_assets(&self, ctx: &mut Ctx) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        let value: Value = serde_json::from_slice(&body).map_err(|_| Error::http(400, "body is not JSON"))?;
        let Some(list) = value.get("sha256").and_then(Value::as_array) else {
            return Err(Error::http(400, "sha256 must be an array of digests"));
        };
        if list.len() > MAX_MISSING_QUERY {
            return Err(Error::http(413, format!("at most {MAX_MISSING_QUERY} digests")));
        }
        let mut wanted = Vec::with_capacity(list.len());
        for entry in list {
            match entry.as_str().filter(|s| valid_sha256(s)) {
                Some(s) => wanted.push(s.to_string()),
                None => return Err(Error::http(400, "every digest must be a lowercase sha256")),
            }
        }
        Ok(json_response(200, &json!({ "missing": self.agent.assets.missing(&wanted) })))
    }
}
