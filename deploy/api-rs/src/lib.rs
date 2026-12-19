//! sproutd API (crate `sproutd-api`): the one door a control plane uses to reach the admin socket.
//!
//! `BEHAVIOUR.md` is its contract (it began as a port of a Bun adapter, since deleted). The admin socket is
//! 0600 with no auth beyond file mode, so this process (the sproutd user) owns that access and offers a narrow
//! HTTP API on its own unix socket: every call carries `Authorization: Bearer <token>`, every project call names
//! an owner (`X-Sb-Owner`) and a project from which the sproutd app id is DERIVED, only the verbs below exist,
//! and modules and secrets are written here so control needs no write access to sproutd's directories.
//!
//! The same listener also serves the host agent's record verbs (`AGENT.md`, `agent/`): desired state per app, kept in
//! `records.sqlite` and reconciled against sproutd.
//!
//! A control plane can extend this crate from outside it (its own listeners, a desired-state pull, enrollment): `cli`
//! builds the configuration from the environment, [`AuthenticatedDoor`] serves connections it has authenticated, and
//! `ext` is the narrow surface a desired-state pull uses. Every such path enters above the record validation, the
//! fencing and the host-claim check (`claims`), so an extension cannot skip them.

mod admin;
pub(crate) mod agent;
pub mod assets;
mod body;
mod claims;
pub mod cli;
pub mod d1;
mod error;
pub mod ext;
pub mod fail;
pub mod helper;
pub mod kek;
mod modules;
mod multipart;
pub mod r2;
pub mod record;
pub mod safefs;
mod sandbox;
pub mod seal;
mod secrets;
mod store;
pub mod util;
pub mod vfs;
pub mod wire;

use admin::{strip_error, AdminClient};
use body::Body;
use bytes::Bytes;
use error::{Error, Result};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::{HeaderValue, CONTENT_TYPE};
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use serde_json::{json, Map, Value};
use sha2::Digest;
use std::collections::{HashMap, HashSet};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use util::{as_integer, js_cmp, js_len, js_number, njoin, query_get, sha256_hex, url_path};

pub struct Config {
    /// sproutd's admin socket.
    pub admin_socket: String,
    /// Where the adapter listens.
    pub listen: String,
    /// The shared secret control presents.
    pub token: String,
    /// Adapter-owned files: staging/<id>/ and secrets/<id>/.
    pub state_dir: String,
    /// sproutd's STATE: the adapter reads <id>.versions/ to roll back without an upload.
    pub sproutd_state: String,
    /// Unix mode for the listening socket; None leaves whatever bind produced (an unparsable mode, as the Bun adapter does).
    pub socket_mode: Option<u32>,
    /// How long to wait for sproutd's `ok tailing` before answering 504.
    pub tail_handshake: Duration,
    /// The id the control plane places apps on (`placement.host_id`); None takes the one kept in `records.sqlite`.
    pub host_id: Option<String>,
    /// The agent's reconcile tick in milliseconds; 0 runs only the start pass.
    pub reconcile_ms: u64,
    /// The host asset store (`SPROUTD_AGENT_ASSETS_DIR`); None is `<state_dir>/assets`.
    pub assets_dir: Option<String>,
    /// The edge route snapshot (`SPROUTD_AGENT_EDGE_ROUTES`); None is `routes.json` in the assets directory, written only
    /// when that directory exists.
    pub edge_routes: Option<String>,
    /// The data routes' deadline and slots (AGENT.md section 7).
    pub data: DataLimits,
}

/// How long a data request may take in all, and how many may run at once.
#[derive(Debug, Clone)]
pub struct DataLimits {
    /// From the request's receipt: slot wait, busy wait and execution (25 s).
    pub deadline: Duration,
    /// How long a request waits for a slot before it is answered `busy` (5 s).
    pub slot_wait: Duration,
    /// Concurrent requests per app (2) and on the host (8).
    pub per_app: usize,
    pub global: usize,
    /// How long an upload may send nothing before it is cut off with 504 `timeout` (60 s).
    pub body_idle: Duration,
}

impl Default for DataLimits {
    fn default() -> Self {
        Self {
            deadline: Duration::from_secs(25),
            slot_wait: Duration::from_secs(5),
            per_app: 2,
            global: 8,
            body_idle: Duration::from_secs(60),
        }
    }
}

pub const DEFAULT_TAIL_HANDSHAKE: Duration = Duration::from_secs(10);
/// The agent's reconcile tick when `SPROUTD_AGENT_RECONCILE_MS` is unset.
pub const DEFAULT_RECONCILE_MS: u64 = 60_000;

/// sproutd's own bound is 256 MiB; a real module is ~0.4 MiB.
pub const MAX_MODULE_BYTES: usize = 64 * 1024 * 1024;
/// What a host from before the logs window answers to `logs ID N since …`: the old native-host matches `logs` only with 2 or 3 words, so five words reach its
/// generic `error unknown command`; the `usage` text is the verb's own refusal of a bad count. Either one means "no window verb": answer the last lines.
const OLD_HOST_LOGS_REFUSALS: [&str; 2] = ["unknown command", "usage: logs ID [1-1000]"];
const MAX_BODY: usize = MAX_MODULE_BYTES + 1024 * 1024;

const JSON_TYPE: &str = "application/json;charset=utf-8";

/// The sproutd app id for an owner's project: stable, charset-safe, and unguessable across owners.
pub fn app_id(owner: &str, project: &str) -> String {
    format!("{project}_{}", &sha256_hex(format!("owner\0{owner}").as_bytes())[..12])
}

/// The longest project name: an app id is `<project>_<12 hex>` and the daemon takes 64 characters (`valid_app_id`), so 64 - 13.
pub const MAX_PROJECT_LEN: usize = 51;

/// `/^[a-z0-9](?:[a-z0-9-]{1,49}[a-z0-9])?$/`: one character, or 3 to 51 with a dash only inside.
pub fn valid_project(p: &str) -> bool {
    let b = p.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    match b.len() {
        1 => alnum(b[0]),
        3..=MAX_PROJECT_LEN => alnum(b[0]) && alnum(b[b.len() - 1]) && b[1..b.len() - 1].iter().all(|&c| alnum(c) || c == b'-'),
        _ => false,
    }
}

/// `/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/`
pub fn valid_hostname(h: &str) -> bool {
    let b = h.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if b.is_empty() || b.len() > 253 || !alnum(b[0]) || !alnum(b[b.len() - 1]) {
        return false;
    }
    b.iter().all(|&c| alnum(c) || c == b'.' || c == b'-')
}

/// Splits a route key into its hostname and its prefix (`""` for a bare host, else `"/a/b"`).
pub fn split_route_key(key: &str) -> (&str, &str) {
    key.find('/').map_or((key, ""), |i| key.split_at(i))
}

/// A `hosts` entry: `hostname` or `hostname/prefix`. The prefix is 1 to 8 segments of `A-Za-z0-9._~-` and well-formed
/// `%XX` escapes (never `.` or `..`), no trailing slash, at most 200 bytes; the whole key at most 255 bytes.
pub fn valid_route_key(key: &str) -> bool {
    let (host, prefix) = split_route_key(key);
    if !valid_hostname(host) || key.len() > 255 {
        return false;
    }
    if prefix.is_empty() {
        return !key.contains('/');
    }
    if prefix.len() > 200 {
        return false;
    }
    let segments: Vec<&str> = prefix[1..].split('/').collect();
    segments.len() <= 8 && segments.iter().all(|s| valid_route_segment(s))
}

fn valid_route_segment(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || s == "." || s == ".." {
        return false;
    }
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                if !(b.get(i + 1).is_some_and(u8::is_ascii_hexdigit) && b.get(i + 2).is_some_and(u8::is_ascii_hexdigit)) {
                    return false;
                }
                i += 3;
                continue;
            }
            c if c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'~' | b'-') => {}
            _ => return false,
        }
        i += 1;
    }
    true
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// `(version.secrets ?? null) === secretsPath`
fn same_secrets(version: &Value, path: &Option<String>) -> bool {
    let have = version.get("secrets").unwrap_or(&Value::Null);
    match (have, path) {
        (Value::Null, None) => true,
        (Value::String(a), Some(b)) => a == b,
        _ => false,
    }
}

fn active_of(versions: &[Value]) -> Option<&Value> {
    versions.iter().find(|v| truthy(v.get("active")))
}

/// Whether a split (canary) is running: sproutd lists the canary's share as `percent` on its version, and the active one carries the rest.
fn split_running(versions: &[Value]) -> bool {
    versions.iter().any(|v| !truthy(v.get("active")) && v.get("percent").and_then(Value::as_f64).is_some_and(|p| p > 0.0))
}

/// When sproutd rolled back the stored version `vid` with these secrets after it failed its probation (design 023): the newest entry
/// for that module and secrets says `rolledBackAt`. A version deployed again by hand clears the mark, so this reads the newest entry only.
/// `versions` is newest first, as sproutd lists it.
fn rolled_back_at(versions: &[Value], vid: &str, secrets: &Option<String>) -> Option<u64> {
    let entry = versions.iter().find(|v| str_of(v, "id") == Some(vid) && same_secrets(v, secrets))?;
    entry.get("rolledBackAt").and_then(Value::as_u64)
}

/// The secrets files an app needs on disk, from its `versions` (newest first): the active version's, a running split's (the canary serves its share with its own),
/// and the one a probation rollback (design 023) would go back to when that is another module: a code deploy that also changes the secrets is watched, and a
/// rolled-back version whose secrets file was wiped could not start at all (the host's fork server refuses a spawn whose secrets path is missing: a missing file is
/// NOT "no secrets", it is an app that is down). A secrets-only change is not on probation, so the
/// version it replaced (the same module, the old secrets) is not kept: that is where a deleted secret lives. None when no version is active: nothing is wiped then.
fn secrets_to_keep(versions: &[Value], host_abi: Option<&str>) -> Option<HashSet<String>> {
    let at = versions.iter().position(|v| truthy(v.get("active")))?;
    let active = &versions[at];
    let mut keep: HashSet<String> = HashSet::new();
    let mut add = |v: &Value| {
        if let Some(s) = str_of(v, "secrets").filter(|s| !s.is_empty()) {
            keep.insert(s.to_string());
        }
    };
    add(active);
    for v in versions.iter().filter(|v| v.get("percent").and_then(Value::as_f64).is_some_and(|p| p > 0.0)) {
        add(v);
    }
    // The host's rollback_target: the newest stored version before the active one that was not itself rolled back and that this daemon's ABI can load (a version
    // tagged for another generation, staged beside the live one, is never a target).
    let loads_here = |v: &Value| match (str_of(v, "abi"), host_abi) {
        (Some(tag), Some(abi)) => tag.is_empty() || tag == abi,
        _ => true,
    };
    if let Some(target) = versions[at + 1..].iter().find(|v| v.get("rolledBackAt").is_none_or(Value::is_null) && loads_here(v)) {
        if str_of(target, "id") != str_of(active, "id") {
            add(target);
        }
    }
    Some(keep)
}

fn json_response(status: u16, body: &Value) -> Response<Body> {
    let mut r = Response::new(Body::Full(Some(Bytes::from(serde_json::to_vec(body).unwrap_or_default()))));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(JSON_TYPE));
    r
}

fn error_response(error: Error, method: &str, path: &str) -> Response<Body> {
    match http_error(error, method, path) {
        Error::Http { status, message, extra } => {
            let mut body = Map::new();
            body.insert("error".into(), Value::String(message));
            body.extend(extra);
            json_response(status, &Value::Object(body))
        }
        _ => {
            let mut r = Response::new(Body::Full(None));
            *r.status_mut() = StatusCode::PAYLOAD_TOO_LARGE;
            r.headers_mut().insert("connection", HeaderValue::from_static("close"));
            r
        }
    }
}

/// The answer an error stands for, as `Error::Http` (only `TooLarge` stays as it is), so a caller can add keys to it
/// before it is sent. Unexpected failures are logged here, once.
fn http_error(error: Error, method: &str, path: &str) -> Error {
    match error {
        Error::Io(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => {
            Error::http(503, "sproutd admin socket unavailable")
        }
        Error::Io(e) => failure(method, path, &e.to_string()),
        Error::Other(m) => failure(method, path, &m),
        other => other,
    }
}

fn failure(method: &str, path: &str, message: &str) -> Error {
    eprintln!("adapter: {method} {path}: {message}");
    Error::http(500, "adapter failure")
}

/// Header values are bytes; Bun reads them as Latin-1 (so a UTF-8 owner is hashed as its Latin-1 reading).
fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<String> = headers.get_all(name).iter().map(|v| v.as_bytes().iter().map(|&b| b as char).collect()).collect();
    (!values.is_empty()).then(|| values.join(", "))
}

fn owner_ok(owner: &Option<String>) -> Result<&str> {
    match owner {
        Some(o) if !o.is_empty() && js_len(o) <= 256 && !o.contains('\0') => Ok(o),
        _ => Err(Error::http(400, "X-Sb-Owner is required")),
    }
}

fn token_matches(supplied: Option<&str>, expected: &str) -> bool {
    let a = sha2::Sha256::digest(supplied.unwrap_or("").as_bytes());
    let b = sha2::Sha256::digest(expected.as_bytes());
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    supplied.is_some() && diff == 0
}

/// `authorization?.replace(/^Bearer\s+/i, "")`
fn strip_bearer(value: &str) -> &str {
    if value.len() >= 6 && value.is_char_boundary(6) && value[..6].eq_ignore_ascii_case("bearer") {
        let rest = &value[6..];
        let trimmed = rest.trim_start_matches(util::is_js_space);
        if trimmed.len() < rest.len() {
            return trimmed;
        }
    }
    value
}

struct Ctx {
    method: Method,
    path: String,
    query: String,
    owner: Option<String>,
    content_type: Option<String>,
    content_length: usize,
    headers: HeaderMap,
    body: Option<Incoming>,
    /// When the request was received: the data routes' deadline counts from here.
    received: std::time::Instant,
}

impl Ctx {
    async fn bytes(&mut self) -> Result<Vec<u8>> {
        let mut body = self.body.take().ok_or_else(|| Error::Other("body already read".into()))?;
        let mut out = Vec::with_capacity(self.content_length.min(MAX_BODY)); // one allocation for a known length, not doubling copies
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|e| Error::Other(e.to_string()))?;
            if let Some(data) = frame.data_ref() {
                out.extend_from_slice(data);
                if out.len() > MAX_BODY {
                    return Err(Error::TooLarge);
                }
            }
        }
        Ok(out)
    }

    /// The body, at most `max` bytes: a longer one is a 413 `too-large` before it is all read.
    async fn bytes_max(&mut self, max: usize) -> Result<Vec<u8>> {
        let too_large = || Error::http_with(413, format!("the body must be at most {max} bytes"), "reason", "too-large".into());
        if self.content_length > max {
            return Err(too_large());
        }
        let mut body = self.body.take().ok_or_else(|| Error::Other("body already read".into()))?;
        let mut out = Vec::with_capacity(self.content_length.min(max));
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|e| Error::Other(e.to_string()))?;
            if let Some(data) = frame.data_ref() {
                out.extend_from_slice(data);
                if out.len() > max {
                    return Err(too_large());
                }
            }
        }
        Ok(out)
    }

    /// `request.json().catch(() => null)`
    async fn json(&mut self) -> Result<Option<Value>> {
        Ok(serde_json::from_slice(&self.bytes().await?).ok())
    }
}

pub struct Adapter {
    config: Config,
    admin: AdminClient,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    agent: agent::Agent,
    /// The daemon's ABI, asked once per admin socket (agent/stage.rs `host_abi`).
    host_abi: Mutex<Option<(SocketId, Option<String>)>>,
    /// Whether the daemon takes the `copies=1` word on `deploy` (design 048), as far as this agent has found out: Some(false) once a daemon from before process
    /// copies refused it (usage) or answered `copies ID` with unknown command. Per socket file, like `host_abi`: a swap or restart is a new file, so it is asked again.
    host_copies: Mutex<Option<(SocketId, bool)>>,
}

/// Which socket file the admin path was when it was last asked: a daemon that takes the path over (a swap, a restart) is a new file.
pub(crate) type SocketId = (u64, i64, i64);

/// 16 hex digits from the OS; falls back to the clock and a counter if /dev/urandom cannot be read.
pub(crate) fn random_suffix() -> String {
    use std::io::Read;
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut bytes = [0u8; 8];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).is_err() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let seed = format!("{now}:{}:{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed));
        bytes.copy_from_slice(&sha2::Sha256::digest(seed.as_bytes())[..8]);
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn num_json(n: f64) -> Value {
    as_integer(n).map(Value::from).unwrap_or_else(|| serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null))
}

fn parse_list(lines: &[String]) -> Vec<Value> {
    lines
        .iter()
        .filter(|l| l.starts_with("app "))
        .map(|line| {
            let w: Vec<&str> = line.split(' ').collect();
            let mut m = Map::new();
            m.insert("id".into(), w[1].into());
            if let Some(state) = w.get(2) {
                m.insert("state".into(), (*state).into());
            }
            if let Some(module) = w.get(3) {
                m.insert("module".into(), (*module).into());
            }
            m.insert("hosts".into(), Value::Array(w.iter().skip(4).map(|h| Value::from(*h)).collect()));
            Value::Object(m)
        })
        .collect()
}

fn app_hosts(app: &Value) -> Vec<String> {
    app["hosts"].as_array().map(|a| a.iter().filter_map(|h| h.as_str().map(String::from)).collect()).unwrap_or_default()
}

fn parse_limits(reply: &str) -> Vec<(String, f64)> {
    reply
        .split(' ')
        .filter_map(|part| {
            let mut it = part.split('=');
            let key = it.next()?;
            let value = js_number(it.next()?)?;
            Some((key.to_string(), value))
        })
        .collect()
}

/// A reply of the form `ok <json>`.
fn json_after_ok(reply: &str) -> Result<Value> {
    Ok(serde_json::from_str(reply.get(3..).unwrap_or(""))?)
}

impl Adapter {
    pub fn new(config: Config) -> Arc<Self> {
        let admin = AdminClient::new(&config.admin_socket, config.tail_handshake);
        let agent = agent::Agent::new(&config.state_dir)
            .with_assets(config.assets_dir.as_deref(), config.edge_routes.as_deref())
            .with_data(config.data.clone());
        Arc::new(Self {
            config,
            admin,
            locks: Mutex::new(HashMap::new()),
            agent,
            host_abi: Mutex::new(None),
            host_copies: Mutex::new(None),
        })
    }

    fn staging_dir(&self, id: &str) -> String {
        njoin(&[&self.config.state_dir, "staging", id])
    }
    fn secrets_dir(&self, id: &str) -> String {
        njoin(&[&self.config.state_dir, "secrets", id])
    }
    fn versions_dir(&self, id: &str) -> String {
        njoin(&[&self.config.sproutd_state, &format!("{id}.versions")])
    }

    /// One admin sequence at a time per app (deploy then limits then hosts must not interleave).
    async fn serialized<T>(&self, id: &str, work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
        let lock = self.locks.lock().unwrap().entry(id.to_string()).or_default().clone();
        let guard = lock.lock().await;
        let out = work.await;
        drop(guard);
        let mut map = self.locks.lock().unwrap();
        if Arc::strong_count(&lock) == 2 {
            map.remove(id);
        }
        out
    }

    fn write_file(path: &str, bytes: &[u8], mode: u32) -> Result<()> {
        use std::io::Write;
        let parent = njoin(&[path, ".."]);
        std::fs::DirBuilder::new().recursive(true).mode(0o755).create(parent)?;
        let tmp = format!("{path}.{}.tmp", std::process::id());
        let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(&tmp)?;
        file.write_all(bytes)?;
        drop(file);
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode))?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }

    /// Content-addressed, so a version's secrets path never changes under it (rollback re-reads the path).
    fn prepare_secrets(values: Option<&Value>) -> Result<Option<String>> {
        let Some(values) = values.filter(|v| secrets::has_keys(v)) else { return Ok(None) };
        secrets::render(values)
            .map(Some)
            .map_err(|problems| Error::http_with(422, "secrets cannot be represented by sproutd", "problems", Value::Array(problems)))
    }

    fn write_secrets(&self, id: &str, text: Option<&str>) -> Result<Option<String>> {
        let Some(text) = text else { return Ok(None) };
        let path = njoin(&[&self.secrets_dir(id), &secrets::file_name(text)]);
        if !std::path::Path::new(&path).exists() {
            Self::write_file(&path, text.as_bytes(), 0o600)?;
        }
        Ok(Some(path))
    }

    fn stage_secrets(&self, id: &str, values: Option<&Value>) -> Result<Option<String>> {
        self.write_secrets(id, Self::prepare_secrets(values)?.as_deref())
    }

    async fn versions_of(&self, id: &str) -> Result<Vec<Value>> {
        let reply = self.admin.ok(&["versions", id]).await?;
        match json_after_ok(&reply)? {
            Value::Array(a) => Ok(a),
            _ => Err(Error::Other("versions is not an array".into())),
        }
    }

    /// Wipe the secrets files the running app does not need. A secret that was deleted stays in the files of the versions that ran before the delete, and sproutd
    /// keeps those versions (their modules, for a rollback) forever, so naming a file in a stored version is no reason to keep it: only `secrets_to_keep` is.
    async fn prune_secrets(&self, id: &str) -> Result<()> {
        let dir = self.secrets_dir(id);
        if !std::path::Path::new(&dir).exists() {
            return Ok(());
        }
        // The daemon's ABI decides which stored version is a rollback target. If it cannot be asked, nothing is known about what to keep: skip the prune (a leftover
        // file goes with the next one). `Ok(None)` is a daemon that does not report one (an older one): every version loads there, as in `secrets_to_keep`.
        let abi = match self.host_abi().await {
            Ok(abi) => abi,
            Err(e) => {
                eprintln!("adapter: prune secrets: {id}: the host's ABI is unknown, not pruning: {}", agent::error_text(&e));
                return Ok(());
            }
        };
        let Some(keep) = secrets_to_keep(&self.versions_of(id).await?, abi.as_deref()) else { return Ok(()) };
        // Compared by file name inside the app's directory (a kept path may be spelt another way: a symlinked or relative state dir).
        let keep: HashSet<std::ffi::OsString> =
            keep.iter().filter_map(|p| std::path::Path::new(p).file_name().map(|n| n.to_os_string())).collect();
        for entry in std::fs::read_dir(&dir)? {
            let name = entry?.file_name();
            let text = name.to_string_lossy();
            // `<hash>.env` files that are not kept, and the `<hash>.env.<pid>.tmp` a crash left between write_file's write and its rename.
            let leftover = text.contains(".env.") && text.ends_with(".tmp");
            if (text.ends_with(".env") && !keep.contains(&name)) || leftover {
                let path = njoin(&[&dir, &text]);
                match std::fs::remove_file(&path) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                    _ => {}
                }
            }
        }
        Ok(())
    }

    /// At startup: `prune_secrets` for every app that has a secrets directory and that sproutd still has, so files an older adapter kept (or a crash left between a
    /// deploy and its prune) are wiped without waiting for the next apply. Best effort: it stops at the first failure (sproutd unreachable) and logs it.
    pub(crate) async fn prune_all_secrets(&self) {
        let root = njoin(&[&self.config.state_dir, "secrets"]);
        let Ok(entries) = std::fs::read_dir(&root) else { return };
        let mut ids: Vec<String> =
            entries.flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        ids.sort();
        for id in ids {
            let done = self
                .serialized(&id, async {
                    if self.app_line(&id).await?.is_some() {
                        self.prune_secrets(&id).await?;
                    }
                    Ok(())
                })
                .await;
            if let Err(e) = done {
                eprintln!("adapter: startup prune of secrets: {id}: {}", agent::error_text(&e));
                return;
            }
        }
    }

    /// Validate a limits value and turn it into admin arguments: a 400 touches nothing.
    fn limit_args(limits: &Value) -> Result<Vec<String>> {
        const RANGES: [(&str, &str, i64, i64); 4] = [
            ("memoryMb", "memory-mb", 8, 4096),
            ("cpuMs", "cpu-ms", 10, 600_000),
            ("wallMs", "wall-ms", 100, 600_000),
            ("storageMb", "storage-mb", 1, 1_048_576),
        ];
        let entries: Vec<(String, Option<&Value>)> = match limits {
            Value::Object(m) => m.iter().map(|(k, v)| (k.clone(), Some(v))).collect(),
            Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), Some(v))).collect(),
            _ => Vec::new(),
        };
        let mut args: Vec<String> = Vec::new();
        for (key, value) in entries {
            let Some(&(_, name, min, max)) = RANGES.iter().find(|r| r.0 == key) else {
                return Err(Error::http(400, format!("unknown limit {key}")));
            };
            let n = value.and_then(Value::as_f64).and_then(as_integer).filter(|n| (min..=max).contains(n));
            let Some(n) = n else {
                return Err(Error::http(400, format!("{key} must be an integer from {min} to {max}")));
            };
            args.push(name.into());
            args.push(n.to_string());
        }
        Ok(args)
    }

    async fn apply_limits(&self, id: &str, args: &[String]) -> Result<Option<String>> {
        if args.is_empty() {
            return Ok(None);
        }
        let mut line: Vec<&str> = vec!["limits", id];
        line.extend(args.iter().map(String::as_str));
        Ok(Some(self.admin.ok(&line).await?))
    }

    async fn app_line(&self, id: &str) -> Result<Option<Value>> {
        let lines = self.admin.command(&["list"]).await?;
        Ok(parse_list(&lines).into_iter().find(|a| str_of(a, "id") == Some(id)))
    }

    async fn require_app(&self, id: &str) -> Result<Value> {
        self.app_line(id).await?.ok_or_else(|| Error::reason(404, "unknown app", "unknown-app"))
    }

    /// `limits <id>` as sproutd reports them: `(memory-mb, 128)` pairs.
    async fn current_limits(&self, id: &str) -> Result<Vec<(String, f64)>> {
        let reply = self.admin.ok(&["limits", id]).await?;
        Ok(parse_limits(&reply.split(' ').skip(2).collect::<Vec<_>>().join(" ")))
    }

    /// Which socket file the admin path is now (see `SocketId`).
    pub(crate) fn socket_id(&self) -> Result<SocketId> {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(&self.config.admin_socket)?;
        Ok((meta.ino(), meta.ctime(), meta.ctime_nsec()))
    }

    /// False once this daemon (this socket file) is known not to take `copies=1`.
    fn host_takes_copies(&self) -> bool {
        let Ok(id) = self.socket_id() else { return true };
        !matches!(&*self.host_copies.lock().unwrap(), Some((seen, false)) if *seen == id)
    }

    fn note_host_copies(&self, takes: bool) {
        if let Ok(id) = self.socket_id() {
            *self.host_copies.lock().unwrap() = Some((id, takes));
        }
    }

    /// Design 048: whether a version may have process copies is a property of the VERSION, said by its deploy (`copies=1`) and never inherited, so every
    /// `deploy` line this agent sends for a record goes through here. `copies` is the record's answer (`wanted_copies`); the word is left out for a daemon from
    /// before process copies, which answers a usage error: that is learned once per socket file, and only when the same line without the word is accepted
    /// (the usage text is the same for any bad line, so a refusal that has another cause must not mark the daemon).
    async fn send_deploy(&self, id: &str, module_path: &str, secrets_path: Option<&str>, copies: bool) -> Result<String> {
        let mut line = vec!["deploy", id, module_path];
        if let Some(s) = secrets_path {
            line.push(s);
        }
        if copies && self.host_takes_copies() {
            line.push("copies=1");
            match self.admin.ok(&line).await {
                Err(Error::Http { message, .. }) if message.starts_with("usage: deploy") => {
                    line.pop();
                    let reply = self.admin.ok(&line).await?;
                    self.note_host_copies(false);
                    return Ok(reply);
                }
                other => {
                    if other.is_ok() {
                        self.note_host_copies(true);
                    }
                    return other;
                }
            }
        }
        self.admin.ok(&line).await
    }

    /// The record's answer to "may this version have copies": no Durable Object binding (two workers of one object would overlap) and no operator override
    /// (`limits.copies = 0`, written by the Cloud from its own table). Storage capture is not in the record: it is host configuration, and the host refuses
    /// copies for a captured app at every spawn. Fails closed: anything the record does not say is a no.
    pub(crate) fn wanted_copies(record: &record::AppRecord) -> bool {
        record.limits.copies != Some(0) && !record.bindings.iter().any(|b| b.kind == record::BindingKind::Do)
    }

    /// Switch the running version's copies off when the record says no and the host still says yes (a binding or an operator override that arrived without a
    /// new module). Returns whether a `limits ID copies 0` was sent. A daemon from before process copies answers `copies ID` with unknown command: nothing to do.
    pub(crate) async fn copies_off(&self, id: &str) -> Result<bool> {
        if !self.host_takes_copies() {
            return Ok(false);
        }
        let lines = self.admin.command(&["copies", id]).await?;
        let last = lines.last().map(String::as_str).unwrap_or("");
        if last.starts_with("ok copies") {
            self.note_host_copies(true);
            if last.split(' ').any(|w| w == "eligible=1") {
                self.admin.ok(&["limits", id, "copies", "0"]).await?;
                return Ok(true);
            }
        } else if strip_error(last) == "unknown command" {
            self.note_host_copies(false);
        }
        Ok(false)
    }

    /// The mirror of `copies_off`: whether the running version lacks the flag the record now wants (it was deployed before copies were on, or while an operator
    /// override or a Durable Object binding said no). The flag is a property of the version and only a deploy can set it, so the caller redeploys the SAME module with
    /// `copies=1`. `eligible` is the flag itself, not the host's switch, so this is true once per version: after the redeploy it reads 1 and stays 1. A daemon from
    /// before process copies answers `copies ID` with unknown command: false, and it is never asked again for this socket.
    pub(crate) async fn copies_flag_missing(&self, id: &str) -> Result<bool> {
        if !self.host_takes_copies() {
            return Ok(false);
        }
        let lines = self.admin.command(&["copies", id]).await?;
        let last = lines.last().map(String::as_str).unwrap_or("");
        if last.starts_with("ok copies") {
            self.note_host_copies(true);
            return Ok(last.split(' ').any(|w| w == "eligible=0"));
        }
        if strip_error(last) == "unknown command" {
            self.note_host_copies(false);
        }
        Ok(false)
    }

    /// `deploy <id> <module> [<secrets>] [copies=1]`, then `versions` must say `vid` is the one serving.
    async fn activate(&self, id: &str, module_path: &str, vid: &str, secrets_path: &Option<String>, copies: bool) -> Result<()> {
        self.send_deploy(id, module_path, secrets_path.as_deref(), copies).await?;
        let versions = self.versions_of(id).await?;
        if active_of(&versions).and_then(|v| str_of(v, "id")) != Some(vid) {
            return Err(Error::http(500, "sproutd is serving a different version than the one deployed"));
        }
        Ok(())
    }

    /// The hosts diff: `unhost` what the app has and `want` lacks, then `host` the missing ones (each must answer `ok`).
    async fn apply_hosts(&self, id: &str, have: &[String], want: &[String]) -> Result<()> {
        for host in have {
            if !want.contains(host) {
                self.admin.ok(&["unhost", host]).await?;
            }
        }
        for host in want {
            if have.contains(host) {
                continue;
            }
            let lines = self.admin.command(&["host", id, host]).await?;
            let last = lines.last().map(String::as_str).unwrap_or("");
            if last != "ok" {
                return Err(Error::http(409, format!("{host}: {}", strip_error(last))));
            }
        }
        Ok(())
    }

    /// What a removed app leaves in the adapter's own directories.
    fn remove_app_files(&self, id: &str) -> Result<()> {
        for dir in [self.secrets_dir(id), self.staging_dir(id)] {
            match std::fs::remove_dir_all(&dir) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
        }
        Ok(())
    }

    async fn status(&self, id: &str) -> Result<Value> {
        let Some(app) = self.app_line(id).await? else {
            return Ok(json!({ "id": id, "exists": false }));
        };
        let versions = self.versions_of(id).await?;
        let limits = self.current_limits(id).await?;
        let get = |k: &str| limits.iter().find(|(n, _)| n == k).map(|(_, v)| num_json(*v));
        let mut lim = Map::new();
        for (out, key) in [("memoryMb", "memory-mb"), ("cpuMs", "cpu-ms"), ("wallMs", "wall-ms"), ("storageMb", "storage-mb")] {
            if let Some(v) = get(key) {
                lim.insert(out.into(), v);
            }
        }
        let active = active_of(&versions).and_then(|v| v.get("id")).cloned().unwrap_or(Value::Null);
        let mut out = Map::new();
        out.insert("id".into(), id.into());
        out.insert("exists".into(), true.into());
        if let Some(state) = app.get("state") {
            out.insert("state".into(), state.clone());
        }
        out.insert("hosts".into(), app["hosts"].clone());
        out.insert("activeVersion".into(), active);
        out.insert("versions".into(), Value::Array(versions));
        out.insert("limits".into(), Value::Object(lim));
        Ok(Value::Object(out))
    }

    /// The error to report once `vid` is live and a later step (`failed_step`: limits, rate, hosts...) failed: restore the previous version if there was one, and say
    /// which is live. A change of the secrets alone (the module already served) is not restored: the new secrets stay and only `failed_step` is reported as failed, since
    /// putting the old secrets back would bring a deleted secret back, once per retry of the step, and the retry would then deploy the new ones again. Its error says
    /// `"state":"deployed"` and `"failedStep"`; the next apply finds the secrets already served and goes straight to the step.
    async fn after_activation(
        &self,
        id: &str,
        vid: &str,
        secrets_path: &Option<String>,
        previous: &Option<Value>,
        failed_step: &str,
        error: Error,
    ) -> Error {
        let mut state = Map::new();
        state.insert("state".into(), "deployed".into());
        state.insert("activeVersion".into(), vid.into());
        if let Some(previous) = previous {
            let prev_id = str_of(previous, "id").unwrap_or("").to_string();
            if prev_id == vid && !same_secrets(previous, secrets_path) {
                state.insert("failedStep".into(), failed_step.into());
                // The old secrets are of no use now: wipe them rather than wait for the next apply (best effort, as everywhere).
                if let Err(e) = self.prune_secrets(id).await {
                    eprintln!("adapter: {id}: prune secrets: {}", agent::error_text(&e));
                }
                return error.with_extra(state);
            }
            let restored = prev_id != vid && self.admin.ok(&["rollback", id, &prev_id]).await.is_ok();
            if restored {
                state.insert("state".into(), "rolled-back".into());
                state.insert("activeVersion".into(), prev_id.into());
            } else {
                state.insert("rollback".into(), "failed".into());
            }
        }
        error.with_extra(state)
    }

    async fn deploy(
        &self,
        id: &str,
        module_path: &str,
        vid: &str,
        secrets_path: &Option<String>,
        limits: &Option<Vec<String>>,
    ) -> Result<Value> {
        let existing = self.app_line(id).await?;
        let previous = match existing {
            Some(_) => self.versions_of(id).await?.into_iter().find(|v| truthy(v.get("active"))),
            None => None,
        };
        self.activate(id, module_path, vid, secrets_path, false).await?;
        let applied = async {
            if let Some(limits) = limits {
                self.apply_limits(id, limits).await?;
                // A new app's first worker started with sproutd's defaults and memory applies from the next worker:
                // suspend and resume stops it, so the next request starts one with the requested budget.
                if existing.is_none() {
                    self.admin.ok(&["suspend", id]).await?;
                    self.admin.ok(&["resume", id]).await?;
                }
            }
            Ok(())
        };
        if let Err(error) = applied.await {
            return Err(self.after_activation(id, vid, secrets_path, &previous, "limits", error).await);
        }
        if let Err(error) = self.prune_secrets(id).await {
            let mut state = Map::new();
            state.insert("state".into(), "deployed".into());
            state.insert("activeVersion".into(), vid.into());
            return Err(error.with_extra(state));
        }
        Ok(json!({ "id": id, "vid": vid, "created": existing.is_none() }))
    }

    async fn deploy_route(&self, ctx: &mut Ctx, id: &str) -> Result<Response<Body>> {
        let body = ctx.bytes().await?;
        let form = multipart::parse(ctx.content_type.as_deref(), &body)
            .map_err(|_| Error::http(400, "expected multipart: module, optional secrets and limits (JSON)"))?;
        let parts: &[multipart::Part] = match &form {
            multipart::Form::Multipart(p) => p,
            multipart::Form::UrlEncoded => &[],
        };
        let first = |name: &str| parts.iter().find(|p| p.name == name);
        let module =
            first("module").filter(|p| p.filename.is_some()).map(|p| p.data).ok_or_else(|| Error::http(400, "module is required"))?;
        if module.is_empty() || module.len() > MAX_MODULE_BYTES {
            return Err(Error::http(413, format!("module must be 1 byte to {MAX_MODULE_BYTES} bytes")));
        }
        if !module.starts_with(&[0x7f, 0x45, 0x4c, 0x46]) {
            return Err(Error::http(400, "module is not an ELF shared object"));
        }
        let vid = sha256_hex(module)[..16].to_string();
        let text = |name: &str| first(name).filter(|p| p.filename.is_none()).map(|p| String::from_utf8_lossy(p.data).into_owned());
        if let Some(expected) = text("expectedVid") {
            if expected != vid {
                return Err(Error::http(400, format!("module is {vid}, caller expected {expected}")));
            }
        }
        let parse = |field: &str| -> Result<Option<Value>> {
            let Some(raw) = text(field) else { return Ok(None) };
            match serde_json::from_str::<Value>(&raw) {
                Ok(v @ Value::Object(_)) => Ok(Some(v)),
                _ => Err(Error::http(400, format!("{field} must be a JSON object"))),
            }
        };
        let secrets = parse("secrets")?;
        let limits = parse("limits")?;
        // Everything a caller can get wrong is checked before anything is written or activated.
        let secrets_text = Self::prepare_secrets(secrets.as_ref())?;
        let args = limits.as_ref().map(Self::limit_args).transpose()?;
        // A path of its own per request, so concurrent deploys of one module never share (or remove) each other's file.
        let module_path = njoin(&[&self.staging_dir(id), &format!("{vid}.{}.so", random_suffix())]);
        let result = match Self::write_file(&module_path, module, 0o644) {
            // The secrets file is written under the app's lock: a prune (another deploy's, the startup one) takes the same lock, so it cannot wipe the file between
            // this write and the activation that names it.
            Ok(()) => {
                self.serialized(id, async {
                    let secrets_path = self.write_secrets(id, secrets_text.as_deref())?;
                    self.deploy(id, &module_path, &vid, &secrets_path, &args).await
                })
                .await
            }
            Err(e) => Err(e),
        };
        let _ = std::fs::remove_file(&module_path); // sproutd keeps its own copy (versions-keep > 0)
        Ok(json_response(200, &result?))
    }

    async fn rollback_route(&self, ctx: &mut Ctx, id: &str) -> Result<Response<Body>> {
        let body = ctx.json().await?;
        let vid = body
            .as_ref()
            .and_then(|b| str_of(b, "vid"))
            .filter(|v| v.len() == 16 && v.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
        let Some(vid) = vid.map(String::from) else {
            return Err(Error::http(400, "vid must be 16 hex digits"));
        };
        let secrets = body.as_ref().and_then(|b| b.get("secrets"));
        let force = body.as_ref().and_then(|b| b.get("force")).is_some_and(|f| truthy(Some(f)));
        self.serialized(id, async {
            self.require_app(id).await?;
            let secrets_path = self.stage_secrets(id, secrets)?;
            let versions = self.versions_of(id).await?;
            let known = versions.iter().find(|v| str_of(v, "id") == Some(&vid)); // newest first: the entry `rollback` itself would pick
            let stored = njoin(&[&self.versions_dir(id), &format!("{vid}.so")]);
            let known = match known {
                Some(k) if std::path::Path::new(&stored).exists() => k,
                _ => return Err(Error::reason(404, "version is not stored", "unknown-version")),
            };
            // The secrets files of replaced versions are wiped (`prune_secrets`), so a version that ran with other secrets than the current ones cannot go back to
            // them. Control's rule is "the module, with the project's current secrets", and that changes what the app reads, so it is refused unless the caller says
            // `"force": true` (the Cloud's `--force`): then the module goes back and the current secrets stay.
            let gone = str_of(known, "secrets").filter(|s| !s.is_empty()).filter(|s| !std::path::Path::new(s).exists());
            if gone.is_some() && !same_secrets(known, &secrets_path) && !force {
                return Err(Error::reason(
                    409,
                    &format!("version {vid} ran with secrets that were wiped from this host: send force to roll back the code with the current secrets"),
                    "secrets-wiped",
                ));
            }
            // `rollback ID VID` restores the secrets that version was last deployed with, so use the verb only when they are the current ones.
            if same_secrets(known, &secrets_path) {
                self.admin.ok(&["rollback", id, &vid]).await?;
                self.prune_secrets(id).await?;
                return Ok(json_response(200, &json!({ "id": id, "vid": vid, "via": "rollback" })));
            }
            let mut line = vec!["deploy", id, stored.as_str()];
            if let Some(s) = &secrets_path {
                line.push(s);
            }
            self.admin.ok(&line).await?;
            let after = self.versions_of(id).await?;
            if active_of(&after).and_then(|v| str_of(v, "id")) != Some(vid.as_str()) {
                return Err(Error::http(500, "sproutd is serving a different version than the one requested"));
            }
            self.prune_secrets(id).await?;
            Ok(json_response(200, &json!({ "id": id, "vid": vid, "via": "deploy" })))
        })
        .await
    }

    /// Apply a project's current secrets to its running version: a redeploy of the same module when they differ.
    async fn secrets_route(&self, ctx: &mut Ctx, id: &str) -> Result<Response<Body>> {
        let body = ctx.json().await?;
        let secrets = match body.as_ref().and_then(|b| b.get("secrets")) {
            Some(s @ Value::Object(_)) => s.clone(),
            _ => return Err(Error::http(400, "secrets must be an object")),
        };
        self.serialized(id, async {
            self.require_app(id).await?;
            let secrets_path = self.stage_secrets(id, Some(&secrets))?;
            let versions = self.versions_of(id).await?;
            let Some(active) = active_of(&versions) else {
                return Err(Error::http(409, "no active version"));
            };
            if same_secrets(active, &secrets_path) {
                self.prune_secrets(id).await?;
                return Ok(json_response(200, &json!({ "id": id, "changed": false })));
            }
            let active_id = str_of(active, "id").unwrap_or("undefined").to_string();
            let stored = njoin(&[&self.versions_dir(id), &format!("{active_id}.so")]);
            if !std::path::Path::new(&stored).exists() {
                return Err(Error::reason(404, "version is not stored", "unknown-version"));
            }
            let mut line = vec!["deploy", id, stored.as_str()];
            if let Some(s) = &secrets_path {
                line.push(s);
            }
            self.admin.ok(&line).await?;
            let after = self.versions_of(id).await?;
            if active_of(&after).and_then(|v| str_of(v, "id")) != Some(active_id.as_str()) {
                return Err(Error::http(500, "sproutd is serving a different version than the one requested"));
            }
            self.prune_secrets(id).await?;
            Ok(json_response(200, &json!({ "id": id, "changed": true })))
        })
        .await
    }

    async fn hosts_route(&self, ctx: &mut Ctx, id: &str) -> Result<Response<Body>> {
        let body = ctx.json().await?;
        let wanted: Option<Vec<String>> = body
            .as_ref()
            .and_then(|b| b.get("hosts"))
            .and_then(Value::as_array)
            .and_then(|a| a.iter().map(|h| h.as_str().filter(|h| valid_route_key(h)).map(String::from)).collect());
        let Some(wanted) = wanted else {
            return Err(Error::http(400, "hosts must be an array of routes (lowercase hostname, optionally followed by /prefix)"));
        };
        self.serialized(id, async {
            let app = self.require_app(id).await?;
            let mut want: Vec<String> = Vec::new(); // a Set: unique, in order
            for h in wanted {
                if !want.contains(&h) {
                    want.push(h);
                }
            }
            self.apply_hosts(id, &app_hosts(&app), &want).await?;
            let mut sorted = want.clone();
            sorted.sort_by(|a, b| js_cmp(a, b));
            Ok(json_response(200, &json!({ "id": id, "hosts": sorted })))
        })
        .await
    }

    async fn tail_route(&self, ctx: &Ctx) -> Result<Response<Body>> {
        owner_ok(&ctx.owner)?;
        let owner = ctx.owner.as_deref().unwrap_or("");
        let projects: Vec<String> =
            query_get(&ctx.query, "projects").unwrap_or_default().split(',').filter(|p| !p.is_empty()).map(String::from).collect();
        if projects.is_empty() || !projects.iter().all(|p| valid_project(p)) {
            return Err(Error::http(400, "projects must be a comma list of project names"));
        }
        let ids: Vec<String> = projects.iter().map(|p| app_id(owner, p)).collect();
        let allowed: HashSet<String> = ids.iter().cloned().collect();
        let id_refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let (count, mut socket, mut lines) = self.admin.tail(&id_refs).await?;
        let (tx, rx) = mpsc::channel::<Bytes>(256);
        // A second filter on the events themselves: whatever the admin socket sends, only this owner's apps leave.
        let pass = move |line: &str| -> bool {
            match serde_json::from_str::<Value>(line) {
                Ok(Value::Object(event)) => {
                    event.get("type").and_then(Value::as_str) == Some("dropped")
                        || event.get("app").and_then(Value::as_str).is_some_and(|a| allowed.contains(a))
                }
                _ => false,
            }
        };
        tokio::spawn(async move {
            let mut chunk = [0u8; 8192];
            let mut open = true;
            loop {
                while let Some(line) = lines.next() {
                    if pass(&line) && tx.send(Bytes::from(format!("{line}\n"))).await.is_err() {
                        return; // the client went away: dropping the socket ends the tail
                    }
                }
                if !open {
                    return; // sproutd closed the admin connection: dropping the sender ends the HTTP stream
                }
                tokio::select! {
                    n = socket.read(&mut chunk) => match n {
                        Ok(n) if n > 0 => lines.push(&chunk[..n]),
                        _ => open = false,
                    },
                    _ = tx.closed() => return,
                }
            }
        });
        let mut response = Response::new(Body::Stream(rx));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson"));
        response.headers_mut().insert("x-sb-tailing", HeaderValue::from_str(&count.to_string()).unwrap());
        Ok(response)
    }

    async fn route(&self, ctx: &mut Ctx, authorization: Option<String>) -> Result<Response<Body>> {
        let bearer = authorization.as_deref().map(strip_bearer);
        if !token_matches(bearer, &self.config.token) {
            return Err(Error::http(401, "unauthorized"));
        }
        let path = ctx.path.clone();
        let method = ctx.method.clone();
        let get = method == Method::GET;

        // Operator scope: the control token only. These name no owner.
        if get && path == "/v1/health" {
            let apps = parse_list(&self.admin.command(&["list"]).await?);
            return Ok(json_response(200, &json!({ "ok": true, "apps": apps.len() })));
        }
        if get && path == "/v1/apps" {
            let apps = parse_list(&self.admin.command(&["list"]).await?);
            return Ok(json_response(200, &json!({ "apps": apps })));
        }
        // Owner scope: the app id is derived from the (owner, project) the caller names.
        if get && path == "/v1/tail" {
            return self.tail_route(ctx).await;
        }
        // Host agent scope: the record names its owner, so no `X-Sb-Owner` (AGENT.md).
        if let Some(reply) = self.agent_route(ctx).await {
            return reply;
        }
        let rest = path.strip_prefix("/v1/projects/").ok_or_else(|| Error::http(404, "not found"))?;
        let (project, action) = match rest.split_once('/') {
            None => (rest, None),
            Some((p, a)) => (p, Some(a)),
        };
        let action_ok = action.is_none_or(|a| !a.is_empty() && a.bytes().all(|c| c.is_ascii_lowercase()));
        if project.is_empty() || !action_ok {
            return Err(Error::http(404, "not found"));
        }
        owner_ok(&ctx.owner)?;
        if !valid_project(project) {
            return Err(Error::http(400, "invalid project name"));
        }
        let id = app_id(ctx.owner.as_deref().unwrap_or(""), project);
        let id = id.as_str();
        let m = method.as_str();

        match (action, m) {
            (None, "GET") => Ok(json_response(200, &self.status(id).await?)),
            (Some("deploy"), "POST") => self.deploy_route(ctx, id).await,
            (Some("rollback"), "POST") => self.rollback_route(ctx, id).await,
            (Some("hosts"), "PUT") => self.hosts_route(ctx, id).await,
            (Some("secrets"), "PUT") => self.secrets_route(ctx, id).await,
            (Some("versions"), "GET") => {
                self.require_app(id).await?;
                Ok(json_response(200, &json!({ "id": id, "versions": self.versions_of(id).await? })))
            }
            (Some("limits"), "PUT") => {
                let limits = match ctx.json().await? {
                    Some(v @ (Value::Object(_) | Value::Array(_))) => v,
                    _ => return Err(Error::http(400, "limits must be a JSON object")),
                };
                self.serialized(id, async {
                    self.require_app(id).await?;
                    self.apply_limits(id, &Self::limit_args(&limits)?).await?;
                    Ok(json_response(200, &json!({ "id": id, "ok": true })))
                })
                .await
            }
            (Some("logs"), "GET") => {
                // The last `lines` lines (default 100), or, with `since`, `until` or `skip` (digits, at most 15), a window of the stamped lines: a page of at most
                // `lines` (default 1000), `more` and the cursor `next` (logs step 2). A host without the window refuses the verb: the answer is then the last lines.
                let windowed = ["since", "until", "skip"].iter().any(|k| query_get(&ctx.query, k).is_some());
                let lines = query_get(&ctx.query, "lines").unwrap_or_else(|| if windowed { "1000" } else { "100" }.into());
                let lines = js_number(&lines).and_then(as_integer).filter(|n| (1..=1000).contains(n));
                let Some(lines) = lines else { return Err(Error::http(400, "lines must be 1 to 1000")) };
                let mut stamps: Vec<(&str, String)> = Vec::new();
                for name in ["since", "until", "skip"] {
                    if let Some(raw) = query_get(&ctx.query, name) {
                        if raw.is_empty() || raw.len() > 15 || !raw.bytes().all(|b| b.is_ascii_digit()) {
                            return Err(Error::http(400, format!("{name} must be a whole number")));
                        }
                        stamps.push((name, raw));
                    }
                }
                self.require_app(id).await?;
                if windowed {
                    let mut args: Vec<String> = vec!["logs".into(), id.into(), lines.to_string()];
                    for (name, raw) in &stamps {
                        args.push((*name).into());
                        args.push(raw.clone());
                    }
                    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
                    match self.admin.ok(&refs).await {
                        Ok(reply) => {
                            let page = json_after_ok(&reply)?;
                            let more = page.get("more").and_then(Value::as_bool).unwrap_or(false);
                            let mut out = json!({ "id": id, "lines": page.get("lines").cloned().unwrap_or(Value::Null), "windowed": true, "more": more });
                            if more {
                                out["next"] = json!({ "until": page.get("until").cloned().unwrap_or(Value::Null), "skip": page.get("skip").cloned().unwrap_or(Value::Null) });
                            }
                            return Ok(json_response(200, &out));
                        }
                        // Only a host without the window verb falls back to the last lines.
                        Err(Error::Http { status: 409, message, .. }) if OLD_HOST_LOGS_REFUSALS.contains(&message.as_str()) => {}
                        Err(e) => return Err(e),
                    }
                }
                let reply = self.admin.ok(&["logs", id, &lines.to_string()]).await?;
                Ok(json_response(200, &json!({ "id": id, "lines": json_after_ok(&reply)? })))
            }
            (None, "DELETE") => {
                let purge = query_get(&ctx.query, "purge").as_deref() == Some("1");
                self.serialized(id, async {
                    if self.app_line(id).await?.is_none() {
                        return Ok(json_response(200, &json!({ "id": id, "removed": false })));
                    }
                    self.admin.ok(&["remove", id]).await?;
                    self.remove_app_files(id)?;
                    let mut purged = false;
                    if purge {
                        self.admin.ok(&["purge", id]).await?;
                        purged = true;
                    }
                    Ok(json_response(200, &json!({ "id": id, "removed": true, "purged": purged })))
                })
                .await
            }
            _ => Err(Error::http(404, "not found")),
        }
    }

    /// Answer one request. The work runs as its own task, so a client that hangs up mid-deploy does not
    /// abandon an admin sequence half way (the Bun adapter's handler is never cancelled either).
    pub async fn handle(self: &Arc<Self>, request: Request<Incoming>) -> Response<Body> {
        let too_large = request
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .is_some_and(|n| n > MAX_BODY as u64);
        let method = request.method().clone();
        let raw_path = request.uri().path().to_string();
        let path = url_path(&raw_path);
        if too_large {
            return error_response(Error::TooLarge, method.as_str(), &path);
        }
        let headers = request.headers().clone();
        let mut ctx = Ctx {
            method: method.clone(),
            path: path.clone(),
            query: request.uri().query().unwrap_or("").to_string(),
            owner: header_text(&headers, "x-sb-owner"),
            content_type: headers.get(CONTENT_TYPE).map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()),
            content_length: headers.get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse().ok()).unwrap_or(0),
            headers: headers.clone(),
            body: Some(request.into_body()),
            received: std::time::Instant::now(),
        };
        let authorization = header_text(&headers, "authorization");
        let this = self.clone();
        let task = tokio::spawn(async move { this.route(&mut ctx, authorization).await });
        let result = match task.await {
            Ok(r) => r,
            Err(e) => Err(Error::Other(format!("handler panicked: {e}"))),
        };
        match result {
            Ok(response) => response,
            Err(error) => error_response(error, method.as_str(), &path),
        }
    }

    /// Prepare directories and the listening socket.
    pub fn listen(&self) -> std::io::Result<tokio::net::UnixListener> {
        let c = &self.config;
        if std::path::Path::new(&c.listen).exists() {
            std::fs::remove_file(&c.listen)?;
        }
        std::fs::DirBuilder::new().recursive(true).mode(0o750).create(njoin(&[&c.state_dir, "staging"]))?;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(njoin(&[&c.state_dir, "secrets"]))?;
        let listener = tokio::net::UnixListener::bind(&c.listen)?;
        if let Some(mode) = c.socket_mode {
            // The socket exists; the unit's RuntimeDirectoryMode still applies if this fails.
            let _ = std::fs::set_permissions(&c.listen, std::fs::Permissions::from_mode(mode));
        }
        Ok(listener)
    }
}

/// Accept connections until the process is killed.
pub async fn serve(adapter: Arc<Adapter>, listener: tokio::net::UnixListener) {
    use hyper_util::rt::TokioIo;
    loop {
        let Ok((stream, _)) = listener.accept().await else { continue };
        let adapter = adapter.clone();
        tokio::spawn(async move {
            let service = hyper::service::service_fn(move |req| {
                let adapter = adapter.clone();
                async move { Ok::<_, std::convert::Infallible>(adapter.handle(req).await) }
            });
            let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
        });
    }
}

/// A door for connections that something outside this crate has already authenticated (an out-of-tree listener, for
/// example an mTLS one that checked a client certificate): the same routes as [`serve`], with the configured token
/// injected as `Authorization` (replacing whatever the client sent), so `route` keeps its one auth check for every
/// listener and nothing behind it knows which door a request used. The token itself never leaves this type.
///
/// Whoever calls [`AuthenticatedDoor::serve`] vouches for the peer: it is handed the token's authority.
pub struct AuthenticatedDoor {
    adapter: Arc<Adapter>,
    bearer: HeaderValue,
}

impl AuthenticatedDoor {
    /// None when the configured token cannot be sent as a header (the caller should then keep its listener off).
    pub fn new(adapter: Arc<Adapter>) -> Option<Self> {
        let mut bearer = HeaderValue::from_bytes(format!("Bearer {}", adapter.config.token).as_bytes()).ok()?;
        bearer.set_sensitive(true);
        Some(AuthenticatedDoor { adapter, bearer })
    }

    /// Serve one connection the caller has authenticated, until it closes.
    pub async fn serve<S>(&self, stream: S)
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        use hyper_util::rt::TokioIo;
        let (adapter, bearer) = (self.adapter.clone(), self.bearer.clone());
        let service = hyper::service::service_fn(move |mut req: Request<Incoming>| {
            req.headers_mut().insert(hyper::header::AUTHORIZATION, bearer.clone()); // insert drops every client value
            let adapter = adapter.clone();
            async move { Ok::<_, std::convert::Infallible>(adapter.handle(req).await) }
        });
        let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_are_validated_into_arguments_without_touching_anything() {
        let ok = Adapter::limit_args(&json!({"memoryMb":128,"wallMs":30000.0})).unwrap();
        assert_eq!(ok, ["memory-mb", "128", "wall-ms", "30000"]);
        assert!(Adapter::limit_args(&json!({})).unwrap().is_empty());
        for bad in [json!({"memoryMb":7}), json!({"cpuQuota":1}), json!({"memoryMb":"9"}), json!({"memoryMb":128,"cpuMs":1})] {
            assert!(matches!(Adapter::limit_args(&bad), Err(Error::Http { status: 400, .. })), "{bad}");
        }
    }

    fn entry(id: &str, secrets: &str, active: bool) -> Value {
        json!({ "id": id, "secrets": if secrets.is_empty() { Value::Null } else { json!(secrets) }, "active": active, "percent": if active { 100 } else { 0 }, "abi": null, "rolledBackAt": null })
    }

    fn keep(versions: &[Value], abi: Option<&str>) -> Vec<String> {
        let mut out: Vec<String> = secrets_to_keep(versions, abi).unwrap().into_iter().collect();
        out.sort();
        out
    }

    #[test]
    fn the_secrets_to_keep_are_the_active_ones_and_the_target_of_a_probation_rollback_when_it_is_another_module() {
        // Newest first, as sproutd lists. A secrets-only change (same module): the replaced entry is no target, so its file goes.
        let same = [entry("b", "/s/2.env", true), entry("b", "/s/1.env", false), entry("a", "/s/0.env", false)];
        assert_eq!(keep(&same, None), ["/s/2.env"]);
        // A code deploy: the version before it is what the daemon rolls back to.
        let code = [entry("b", "/s/2.env", true), entry("a", "/s/1.env", false), entry("a", "/s/0.env", false)];
        assert_eq!(keep(&code, None), ["/s/1.env", "/s/2.env"]);
        // A version the daemon rolled back is skipped, as the daemon skips it.
        let mut marked = code.to_vec();
        marked[1]["rolledBackAt"] = json!(1_700_000_000_000u64);
        assert_eq!(keep(&marked, None), ["/s/0.env", "/s/2.env"]);
        // A version for another ABI is never a target: the daemon would go past it.
        let mut other = code.to_vec();
        other[1]["abi"] = json!("bbbbbbbb");
        assert_eq!(keep(&other, Some("aaaaaaaa")), ["/s/0.env", "/s/2.env"]);
        assert_eq!(keep(&other, None), ["/s/1.env", "/s/2.env"], "an unknown daemon ABI filters nothing");
        other[1]["abi"] = json!("aaaaaaaa");
        assert_eq!(keep(&other, Some("aaaaaaaa")), ["/s/1.env", "/s/2.env"]);
    }

    #[test]
    fn a_build_id_only_generation_change_keeps_the_same_abi_tag_and_the_same_rollback_target() {
        // Versions carry the 8-hex app ABI tag only; a release that changes the build id (prelude/shared C) keeps that tag.
        // The older version from the previous build id is still the rollback target, and a version for another app ABI is not.
        let mut versions = [entry("b", "/s/2.env", true), entry("a", "/s/1.env", false), entry("a", "/s/0.env", false)];
        versions[0]["abi"] = json!("aaaaaaaa");
        versions[1]["abi"] = json!("aaaaaaaa");
        versions[2]["abi"] = json!("bbbbbbbb");
        assert_eq!(keep(&versions, Some("aaaaaaaa")), ["/s/1.env", "/s/2.env"]);
        // The same list seen by a host of another app ABI (a compiler move): neither older version is loadable, so only the
        // active secrets stay.
        assert_eq!(keep(&versions, Some("cccccccc")), ["/s/2.env"]);
    }

    #[test]
    fn a_running_splits_secrets_stay_and_nothing_is_wiped_without_an_active_version() {
        let mut split = [entry("b", "/s/2.env", true), entry("c", "/s/3.env", false), entry("b", "/s/1.env", false)];
        split[0]["percent"] = json!(80);
        split[1]["percent"] = json!(20);
        assert!(keep(&split, None).contains(&"/s/3.env".to_string()));
        assert!(secrets_to_keep(&[entry("a", "/s/1.env", false)], None).is_none());
        // No secrets at all: nothing to keep, and the (secretless) active version still counts as active.
        assert_eq!(keep(&[entry("a", "", true)], None), Vec::<String>::new());
    }

    #[test]
    fn staging_suffixes_are_sixteen_hex_digits_and_do_not_repeat() {
        let a = random_suffix();
        assert_eq!(a.len(), 16);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(a, random_suffix());
    }
}
