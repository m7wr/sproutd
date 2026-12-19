//! Staging the modules an app has for other runtime generations (plan 002b, AGENT.md section 8): the record carries them
//! (`module_variants`), this stores each beside the live version, tagged for its ABI, so that the daemon of that ABI activates it at
//! boot (sproutd `docs/operations.md`, "Generation swap"). A swap is then a handover with nothing left to build.
//!
//! Only a daemon that knows its ABI can be told to stage (`deploy ID MODULE [SECRETS] abi=X`, answered `ok staged`). One from before
//! tags cannot, and the agent does not write sproutd's state itself (its unit mounts it read only): for that daemon the operator
//! stages from the host with the next generation's own `native-host stage`.

use super::error_text;
use crate::error::{Error, Result};
use crate::record::AppRecord;
use crate::{active_of, str_of, Adapter};
use serde_json::{json, Value};

/// An 8-hex ABI tag: the first 8 lowercase hex digits of the generation's 64-hex app ABI (`manifest.json` `"abi"`).
/// A whole 64-hex app ABI or a 64-hex build id is not a tag; the agent never sees build ids, which are provenance only.
pub(crate) fn is_abi_tag(abi: &str) -> bool {
    abi.len() == 8 && abi.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// How one app's module for an ABI stands on this host.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Staged {
    /// Stored just now.
    Stored,
    /// Stored before, with the secrets the live version has.
    Already,
    /// Cannot be stored: the reason.
    Missing(String),
    Error(String),
}

impl Staged {
    pub(crate) fn to_json(&self, app_id: &str, module: Option<&str>) -> Value {
        let (status, detail) = match self {
            Staged::Stored => ("staged", None),
            Staged::Already => ("already", None),
            Staged::Missing(d) => ("missing", Some(d.as_str())),
            Staged::Error(d) => ("error", Some(d.as_str())),
        };
        let mut v = json!({ "app_id": app_id, "status": status });
        if let Some(d) = detail {
            v["detail"] = d.into();
        }
        if let Some(m) = module {
            v["module_sha256"] = m.into();
        }
        v
    }
}

impl Adapter {
    /// The ABI (8 hex) the running daemon was built as: Ok(None) when it does not say (a daemon from before plan 002 answers an error), Err when
    /// the admin socket cannot be reached (an apply is retried; it must not take the primary module for "unknown" while a swap hands the path over).
    /// Asked once per socket file: a daemon that takes the admin path over is a new file, so the next call asks again, and a pass sends no `abi` line otherwise.
    pub(crate) async fn host_abi(&self) -> Result<Option<String>> {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(&self.config.admin_socket)?;
        let id = (meta.ino(), meta.ctime(), meta.ctime_nsec());
        if let Some((seen, abi)) = &*self.host_abi.lock().unwrap() {
            if *seen == id {
                return Ok(abi.clone());
            }
        }
        let lines = self.admin.command(&["abi"]).await?;
        let abi = lines
            .last()
            .and_then(|l| l.strip_prefix("ok abi "))
            .filter(|a| is_abi_tag(a))
            .map(String::from);
        *self.host_abi.lock().unwrap() = Some((id, abi.clone()));
        Ok(abi)
    }

    /// Make sure `record`'s module for `abi` is stored on this host beside the app's live version. `dry_run` only reports. Runs under the
    /// app's lock (the caller's).
    pub(crate) async fn stage_variant(&self, record: &AppRecord, abi: &str, host_abi: Option<&str>, dry_run: bool) -> Staged {
        let id = record.app_id.as_str();
        let Some(variant) = record.module_variants.get(abi) else {
            return Staged::Missing("the record has no module for that ABI".into());
        };
        if host_abi == Some(abi) {
            return Staged::Already; // the daemon runs that ABI: its module is the live one, not a staged one
        }
        let Some(host_abi) = host_abi else {
            return Staged::Missing(
                "this daemon does not know its ABI and cannot stage (stage from the host with the next generation's native-host stage)"
                    .into(),
            );
        };
        let _ = host_abi;
        if !self.agent.modules.exists(&variant.sha256) {
            return Staged::Missing("the module's bytes are not on this host yet".into());
        }
        let versions = match self.versions_of(id).await {
            Ok(v) => v,
            Err(e) => return Staged::Error(error_text(&e)),
        };
        let secrets = active_of(&versions).and_then(|v| str_of(v, "secrets")).filter(|s| !s.is_empty()).map(String::from);
        // Already: a stored version of this module, tagged for the ABI, with the secrets the live one has (a rotated secret must reach it).
        let staged = versions.iter().any(|v| {
            str_of(v, "id") == Some(variant.vid.as_str())
                && str_of(v, "abi") == Some(abi)
                && str_of(v, "secrets").filter(|s| !s.is_empty()).map(String::from) == secrets
        });
        if staged {
            return Staged::Already;
        }
        if dry_run {
            return Staged::Missing("not staged yet".into());
        }
        let path = self.agent.modules.path(&variant.sha256);
        let tag = format!("abi={abi}");
        let mut line = vec!["deploy", id, path.as_str()];
        if let Some(s) = &secrets {
            line.push(s);
        }
        line.push(&tag);
        match self.admin.command(&line).await {
            Ok(lines) if lines.last().is_some_and(|l| l.starts_with("ok staged ")) => Staged::Stored,
            Ok(lines) => Staged::Error(lines.last().cloned().unwrap_or_default()),
            Err(e) => Staged::Error(error_text(&e)),
        }
    }

    /// Stage every variant `record` carries for ABIs other than this daemon's, after an apply. Best effort: the record is applied either
    /// way, and `POST /v1/stage` (the gate) reports what is missing.
    pub(crate) async fn stage_after_apply(&self, record: &AppRecord, host_abi: Option<&str>) {
        if host_abi.is_none() {
            return;
        }
        for abi in record.module_variants.keys() {
            if Some(abi.as_str()) == host_abi {
                continue;
            }
            match self.stage_variant(record, abi, host_abi, false).await {
                Staged::Stored | Staged::Already => {}
                Staged::Missing(why) | Staged::Error(why) => eprintln!("adapter: stage {} for abi {abi}: {why}", record.app_id),
            }
        }
    }

    /// `POST /v1/stage {abi, dry_run}`: one answer per app on this host, for the Cloud's preflight and its stage step.
    pub(crate) async fn stage_all(&self, abi: &str, dry_run: bool) -> Result<Value> {
        let store = self.agent.store()?;
        let host_abi = self.host_abi().await?;
        let mut results = Vec::new();
        for row in store.rows()? {
            if row.deleted {
                continue;
            }
            let id = row.app_id.clone();
            let out = self
                .serialized(&id, async {
                    let Some(row) = store.get(&id)? else { return Ok((Staged::Missing("the record is gone".into()), None)) };
                    let Some(record) = row.app_record()? else { return Ok((Staged::Missing("no record".into()), None)) };
                    if !row.is_applied() {
                        return Ok((Staged::Missing("the record is not applied yet".into()), None));
                    }
                    let module = record.module_variants.get(abi).map(|m| m.sha256.clone());
                    Ok::<_, Error>((self.stage_variant(&record, abi, host_abi.as_deref(), dry_run).await, module))
                })
                .await;
            match out {
                Ok((staged, module)) => results.push(staged.to_json(&id, module.as_deref())),
                Err(e) => results.push(Staged::Error(error_text(&e)).to_json(&id, None)),
            }
        }
        Ok(json!({ "abi": abi, "host_abi": host_abi, "results": results }))
    }
}

#[cfg(test)]
mod tests {
    use super::is_abi_tag;

    #[test]
    fn abi_tags_are_the_eight_hex_app_abi_prefix_never_the_64_hex_abi_or_a_build_id() {
        assert!(is_abi_tag("12eb3d78"));
        assert!(is_abi_tag("00000000"));
        assert!(is_abi_tag("abcdef09"));
        assert!(!is_abi_tag("12EB3D78"), "a tag is lowercase hex");
        assert!(!is_abi_tag(&"a".repeat(64)), "a 64-hex app ABI is not a tag");
        assert!(!is_abi_tag(&"b".repeat(64)), "a 64-hex build id is not an app ABI tag");
        assert!(!is_abi_tag("12eb3d7"), "7 hex is not a tag");
        assert!(!is_abi_tag("12eb3d789"), "9 hex is not a tag");
        assert!(!is_abi_tag("zzzzzzzz"), "non-hex is not a tag");
    }
}
