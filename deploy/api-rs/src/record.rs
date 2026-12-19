//! The AppRecord (schema 1): the desired state of one app on one host, as a control plane ships it. One rule set with two
//! implementations, pinned to each other by the fixtures in `fixtures/app-record/`. `Invalid::path` is what the fixtures assert.
//!
//! Validation walks the raw JSON instead of leaning on serde, for two reasons: the path of the first offending field is
//! part of the contract, and JavaScript has one number type (`17.0` is an integer there, so it is one here).

use crate::util::js_len;
use crate::{app_id, valid_project, valid_route_key};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// Largest integer JavaScript represents exactly: the cap on every unbounded counter.
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;

const TOP_KEYS: [&str; 19] = [
    "schema",
    "app_id",
    "owner",
    "project",
    "record_generation",
    "active",
    "runtime_generation",
    "module",
    "module_variants",
    "hosts",
    "bindings",
    "services",
    "crons",
    "queue_consumers",
    "limits",
    "secrets",
    "egress_policy_ref",
    "assets_manifest_ref",
    "placement",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppRecord {
    pub schema: u64,
    pub app_id: String,
    pub owner: String,
    pub project: String,
    pub record_generation: u64,
    pub active: bool,
    pub runtime_generation: Option<String>,
    pub module: Module,
    /// The module the app runs on another runtime generation, keyed by that generation's ABI (8 hex): the next one's, staged before a swap, or the
    /// previous one's, the way back (plan 002b). Absent reads as none and is always written back, as `{}` when empty.
    #[serde(default)]
    pub module_variants: BTreeMap<String, Module>,
    pub hosts: Vec<String>,
    pub bindings: Vec<Binding>,
    /// Service binding name -> callee app id (same owner).
    pub services: BTreeMap<String, String>,
    pub crons: Vec<String>,
    pub queue_consumers: Vec<QueueConsumer>,
    pub limits: Limits,
    pub secrets: Option<Secrets>,
    pub egress_policy_ref: Option<String>,
    /// `assets/<64 hex>`: the edge asset manifest this app serves. Absent and null both mean none; always written back,
    /// as `null` when none.
    #[serde(default)]
    pub assets_manifest_ref: Option<String>,
    pub placement: Placement,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Module {
    pub sha256: String,
    pub vid: String,
    #[serde(rename = "ref")]
    pub ref_: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BindingKind {
    Kv,
    D1,
    R2,
    Queue,
    Do,
    Ae,
    Ratelimit,
    Assets,
    Secret,
    Service,
}

impl BindingKind {
    const ALL: [(&'static str, BindingKind); 10] = [
        ("kv", BindingKind::Kv),
        ("d1", BindingKind::D1),
        ("r2", BindingKind::R2),
        ("queue", BindingKind::Queue),
        ("do", BindingKind::Do),
        ("ae", BindingKind::Ae),
        ("ratelimit", BindingKind::Ratelimit),
        ("assets", BindingKind::Assets),
        ("secret", BindingKind::Secret),
        ("service", BindingKind::Service),
    ];

    fn parse(s: &str) -> Option<Self> {
        Self::ALL.iter().find(|(n, _)| *n == s).map(|(_, k)| *k)
    }

    /// Kinds that name a provisioned resource, so `resource_id` cannot be null.
    fn needs_resource(self) -> bool {
        matches!(self, BindingKind::Kv | BindingKind::D1 | BindingKind::R2 | BindingKind::Queue)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub name: String,
    pub kind: BindingKind,
    pub resource_id: Option<String>,
    pub config: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueueConsumer {
    pub queue: String,
    pub max_batch_size: u64,
    pub max_batch_timeout_ms: u64,
    pub max_retries: u64,
    pub dead_letter_queue: Option<String>,
}

/// Absent and null both mean "not managed", so `None` is never written back out: a record re-serialises in its
/// canonical form, with the unmanaged limits left out.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wall_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_rps: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_burst: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops_per_sec: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub egress_bytes_per_day: Option<u64>,
    /// 0 is the operator's off switch for process copies of this app (an operator writes it, never a user's spec); absent and
    /// null mean "not forced". No other value is valid: copies are never switched on from here (the deploy says yes, see `Adapter::wanted_copies`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copies: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Secrets {
    /// Sealed box v1 (see `seal`), standard base64.
    pub sealed: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Placement {
    pub host_id: String,
    pub generation: u64,
    pub region: String,
}

/// A refused record: what is wrong, and the path of the first offending field (`hosts[2]`, `limits.rate_burst`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invalid {
    pub message: String,
    pub path: String,
}

impl std::fmt::Display for Invalid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.path)
    }
}

impl std::error::Error for Invalid {}

type Check<T> = Result<T, Invalid>;

fn bad<T>(path: &str, message: &str) -> Check<T> {
    Err(Invalid { message: message.into(), path: path.into() })
}

fn join(base: &str, key: &str) -> String {
    if base.is_empty() {
        key.into()
    } else {
        format!("{base}.{key}")
    }
}

/// `Number.isInteger` semantics: a JSON number is an integer when it is whole and exactly representable.
fn integer(v: &Value) -> Option<i64> {
    let n = v.as_number()?;
    if let Some(i) = n.as_i64() {
        return Some(i);
    }
    let f = n.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= MAX_SAFE as f64).then_some(f as i64)
}

fn object<'a>(v: &'a Value, path: &str) -> Check<&'a Map<String, Value>> {
    match v.as_object() {
        Some(m) => Ok(m),
        None => bad(path, "must be an object"),
    }
}

/// Refuse any key outside `allowed`, then hand back the map.
fn strict_object<'a>(v: &'a Value, path: &str, allowed: &[&str]) -> Check<&'a Map<String, Value>> {
    let m = object(v, path)?;
    if let Some(k) = m.keys().find(|k| !allowed.contains(&k.as_str())) {
        return bad(&join(path, k), "unknown field");
    }
    Ok(m)
}

fn field<'a>(m: &'a Map<String, Value>, base: &str, key: &str) -> Check<&'a Value> {
    match m.get(key) {
        Some(v) => Ok(v),
        None => bad(&join(base, key), "is required"),
    }
}

fn string<'a>(v: &'a Value, path: &str) -> Check<&'a str> {
    match v.as_str() {
        Some(s) => Ok(s),
        None => bad(path, "must be a string"),
    }
}

fn nullable_string(v: &Value, path: &str) -> Check<Option<String>> {
    if v.is_null() {
        return Ok(None);
    }
    Ok(Some(string(v, path)?.to_string()))
}

fn ranged(v: &Value, path: &str, lo: i64, hi: i64) -> Check<u64> {
    match integer(v) {
        Some(i) if (lo..=hi).contains(&i) => Ok(i as u64),
        Some(_) => bad(path, &format!("must be between {lo} and {hi}")),
        None => bad(path, "must be an integer"),
    }
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `^[a-z0-9][a-z0-9_-]{0,63}$`
fn valid_resource_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
}

/// `^[A-Za-z_][A-Za-z0-9_]*$`
fn valid_binding_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && !b[0].is_ascii_digit() && b.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

/// `^[a-z0-9][a-z0-9-]{0,62}$`
fn valid_host_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 63
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

/// `^[a-z0-9-]{1,32}$`
fn valid_region(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

/// A sproutd app id: `<project>_<12 hex>`. Returns the 12-hex suffix.
fn app_id_suffix(s: &str) -> Option<&str> {
    let (project, suffix) = s.rsplit_once('_')?;
    (valid_project(project) && is_hex(suffix, 12)).then_some(suffix)
}

/// Check one cron expression: 1 to 128 characters of `[0-9A-Za-z*,/ -]`, exactly five single-space-separated fields.
fn valid_cron(s: &str) -> bool {
    let chars_ok = s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'*' | b',' | b'/' | b' ' | b'-'));
    chars_ok && !s.is_empty() && s.len() <= 128 && {
        let fields: Vec<&str> = s.split(' ').collect();
        fields.len() == 5 && fields.iter().all(|f| !f.is_empty())
    }
}

/// Validate a JSON value as an AppRecord. The first offending field wins; the field order is the one above.
pub fn validate(value: &Value) -> Result<AppRecord, Invalid> {
    let rec = object(value, "")?;

    match rec.get("schema") {
        None => return bad("schema", "is required"),
        Some(v) if integer(v) == Some(1) => {}
        Some(_) => return bad("schema", "unsupported schema"),
    }
    if let Some(k) = rec.keys().find(|k| !TOP_KEYS.contains(&k.as_str())) {
        return bad(k, "unknown field");
    }

    // owner and project come before app_id: a bad one explains a mismatching id.
    let owner = string(field(rec, "", "owner")?, "owner")?;
    if js_len(owner) < 1 || js_len(owner) > 256 || owner.contains('\0') {
        return bad("owner", "must be 1 to 256 characters without NUL");
    }
    let project = string(field(rec, "", "project")?, "project")?;
    if !valid_project(project) {
        return bad("project", "is not a valid project name");
    }
    let id = string(field(rec, "", "app_id")?, "app_id")?;
    let expected = app_id(owner, project);
    if id != expected {
        return bad("app_id", "does not match owner and project");
    }

    let record_generation = ranged(field(rec, "", "record_generation")?, "record_generation", 1, MAX_SAFE)?;
    let active = match field(rec, "", "active")?.as_bool() {
        Some(b) => b,
        None => return bad("active", "must be a boolean"),
    };
    let runtime_generation = match nullable_string(field(rec, "", "runtime_generation")?, "runtime_generation")? {
        Some(g) if !is_hex(&g, 8) => return bad("runtime_generation", "must be 8 lowercase hex digits or null"),
        g => g,
    };
    let module = module(field(rec, "", "module")?)?;
    let module_variants = match rec.get("module_variants") {
        None => BTreeMap::new(),
        Some(v) => module_variants(v)?,
    };
    let hosts = hosts(field(rec, "", "hosts")?)?;
    let bindings_value = field(rec, "", "bindings")?;
    let services_value = field(rec, "", "services")?;
    let bindings = bindings(bindings_value, services_value)?;
    let services = services(services_value, &bindings, &expected)?;
    let crons = crons(field(rec, "", "crons")?)?;
    let queue_consumers = queue_consumers(field(rec, "", "queue_consumers")?)?;
    let limits = limits(field(rec, "", "limits")?)?;
    let secrets = secrets(field(rec, "", "secrets")?)?;
    let egress_policy_ref = nullable_string(field(rec, "", "egress_policy_ref")?, "egress_policy_ref")?;
    let assets_manifest_ref = match rec.get("assets_manifest_ref") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = string(v, "assets_manifest_ref")?;
            if !s.strip_prefix("assets/").is_some_and(|h| is_hex(h, 64)) {
                return bad("assets_manifest_ref", "must be assets/<64 lowercase hex digits> or null");
            }
            Some(s.to_string())
        }
    };
    let placement = placement(field(rec, "", "placement")?)?;

    Ok(AppRecord {
        schema: 1,
        app_id: expected,
        owner: owner.into(),
        project: project.into(),
        record_generation,
        active,
        runtime_generation,
        module,
        module_variants,
        hosts,
        bindings,
        services,
        crons,
        queue_consumers,
        limits,
        secrets,
        egress_policy_ref,
        assets_manifest_ref,
        placement,
    })
}

impl AppRecord {
    /// The module this host runs for the record (plan 002b): the variant for the ABI its daemon runs; else the primary, unless the primary is known to be
    /// for another ABI. None: nothing in the record runs on this host's generation, the app waits for a rebuild. `host_abi` None (a daemon that does not
    /// know its ABI, one from before tags) always takes the primary.
    pub fn module_for(&self, host_abi: Option<&str>) -> Option<&Module> {
        let Some(abi) = host_abi else { return Some(&self.module) };
        if let Some(v) = self.module_variants.get(abi) {
            return Some(v);
        }
        match &self.runtime_generation {
            Some(g) if g != abi => None,
            _ => Some(&self.module),
        }
    }
}

/// At most this many other generations' modules ride a record.
const MAX_VARIANTS: usize = 4;

fn module_variants(v: &Value) -> Check<BTreeMap<String, Module>> {
    let m = object(v, "module_variants")?;
    if m.len() > MAX_VARIANTS {
        return bad("module_variants", "at most 4 module variants");
    }
    let mut out = BTreeMap::new();
    for (abi, value) in m {
        if !is_hex(abi, 8) {
            return bad(&format!("module_variants.{abi}"), "a variant is keyed by an ABI of 8 lowercase hex digits");
        }
        out.insert(abi.clone(), module_at(value, &format!("module_variants.{abi}"))?);
    }
    Ok(out)
}

fn module(v: &Value) -> Check<Module> {
    module_at(v, "module")
}

fn module_at(v: &Value, at: &str) -> Check<Module> {
    let m = strict_object(v, at, &["sha256", "vid", "ref"])?;
    let sha256 = string(field(m, at, "sha256")?, &format!("{at}.sha256"))?;
    if !is_hex(sha256, 64) {
        return bad(&format!("{at}.sha256"), "must be 64 lowercase hex digits");
    }
    let vid = string(field(m, at, "vid")?, &format!("{at}.vid"))?;
    if vid != &sha256[..16] {
        return bad(&format!("{at}.vid"), "must be the first 16 digits of sha256");
    }
    let ref_ = nullable_string(field(m, at, "ref")?, &format!("{at}.ref"))?;
    Ok(Module { sha256: sha256.into(), vid: vid.into(), ref_ })
}

fn hosts(v: &Value) -> Check<Vec<String>> {
    let Some(list) = v.as_array() else { return bad("hosts", "must be an array") };
    if list.len() > 64 {
        return bad("hosts", "at most 64 hosts");
    }
    let mut out: Vec<String> = Vec::with_capacity(list.len());
    for (i, h) in list.iter().enumerate() {
        let path = format!("hosts[{i}]");
        let h = string(h, &path)?;
        if !valid_route_key(h) {
            return bad(&path, "is not a valid route (a lowercase hostname, optionally followed by /prefix: no trailing slash, no empty or dot segment, at most 8 segments)");
        }
        if out.iter().any(|o| o == h) {
            return bad(&path, "duplicate host");
        }
        out.push(h.into());
    }
    Ok(out)
}

/// `services` is only inspected here to catch a `service` binding without an entry at that binding; the services step
/// reports a malformed `services` itself.
fn bindings(v: &Value, services: &Value) -> Check<Vec<Binding>> {
    let Some(list) = v.as_array() else { return bad("bindings", "must be an array") };
    if list.len() > 64 {
        return bad("bindings", "at most 64 bindings");
    }
    let mut out: Vec<Binding> = Vec::with_capacity(list.len());
    for (i, b) in list.iter().enumerate() {
        let base = format!("bindings[{i}]");
        let m = strict_object(b, &base, &["name", "kind", "resource_id", "config"])?;
        let name_path = join(&base, "name");
        let name = string(field(m, &base, "name")?, &name_path)?;
        if !valid_binding_name(name) {
            return bad(&name_path, "is not a valid binding name");
        }
        if out.iter().any(|o| o.name == name) {
            return bad(&name_path, "duplicate binding name");
        }
        let kind_path = join(&base, "kind");
        let Some(kind) = BindingKind::parse(string(field(m, &base, "kind")?, &kind_path)?) else {
            return bad(&kind_path, "unknown binding kind");
        };
        let res_path = join(&base, "resource_id");
        let resource_id = nullable_string(field(m, &base, "resource_id")?, &res_path)?;
        match &resource_id {
            Some(r) if !valid_resource_id(r) => return bad(&res_path, "is not a valid resource id"),
            None if kind.needs_resource() => return bad(&res_path, "is required for this binding kind"),
            _ => {}
        }
        let config = object(field(m, &base, "config")?, &join(&base, "config"))?.clone();
        if kind == BindingKind::Service {
            if let Some(entries) = services.as_object() {
                if !entries.contains_key(name) {
                    return bad(&base, "service binding has no services entry");
                }
            }
        }
        out.push(Binding { name: name.into(), kind, resource_id, config });
    }
    Ok(out)
}

fn services(v: &Value, bindings: &[Binding], own_id: &str) -> Check<BTreeMap<String, String>> {
    let entries = object(v, "services")?;
    let own_suffix = app_id_suffix(own_id).expect("own id is derived");
    let mut out = BTreeMap::new();
    for (key, callee) in entries {
        let path = join("services", key);
        if !bindings.iter().any(|b| b.name == *key && b.kind == BindingKind::Service) {
            return bad(&path, "does not name a service binding");
        }
        let callee = string(callee, &path)?;
        let Some(suffix) = app_id_suffix(callee) else { return bad(&path, "is not a valid app id") };
        if suffix != own_suffix {
            return bad(&path, "belongs to another owner");
        }
        if callee == own_id {
            return bad(&path, "an app cannot bind to itself");
        }
        out.insert(key.clone(), callee.into());
    }
    // A service binding without an entry was refused in `bindings` whenever `services` was an object.
    Ok(out)
}

fn crons(v: &Value) -> Check<Vec<String>> {
    let Some(list) = v.as_array() else { return bad("crons", "must be an array") };
    if list.len() > 16 {
        return bad("crons", "at most 16 crons");
    }
    let mut out = Vec::with_capacity(list.len());
    for (i, c) in list.iter().enumerate() {
        let path = format!("crons[{i}]");
        let c = string(c, &path)?;
        if !valid_cron(c) {
            return bad(&path, "is not a valid five-field cron expression");
        }
        out.push(c.into());
    }
    Ok(out)
}

fn resource_id(v: &Value, path: &str) -> Check<String> {
    let s = string(v, path)?;
    if !valid_resource_id(s) {
        return bad(path, "is not a valid resource id");
    }
    Ok(s.into())
}

fn queue_consumers(v: &Value) -> Check<Vec<QueueConsumer>> {
    let Some(list) = v.as_array() else { return bad("queue_consumers", "must be an array") };
    if list.len() > 16 {
        return bad("queue_consumers", "at most 16 queue consumers");
    }
    let mut out = Vec::with_capacity(list.len());
    for (i, q) in list.iter().enumerate() {
        let base = format!("queue_consumers[{i}]");
        let keys = ["queue", "max_batch_size", "max_batch_timeout_ms", "max_retries", "dead_letter_queue"];
        let m = strict_object(q, &base, &keys)?;
        let queue = resource_id(field(m, &base, "queue")?, &join(&base, "queue"))?;
        let max_batch_size = ranged(field(m, &base, "max_batch_size")?, &join(&base, "max_batch_size"), 1, 100)?;
        let max_batch_timeout_ms = ranged(field(m, &base, "max_batch_timeout_ms")?, &join(&base, "max_batch_timeout_ms"), 0, 60_000)?;
        let max_retries = ranged(field(m, &base, "max_retries")?, &join(&base, "max_retries"), 0, 100)?;
        let dlq_path = join(&base, "dead_letter_queue");
        let dlq = field(m, &base, "dead_letter_queue")?;
        let dead_letter_queue = if dlq.is_null() { None } else { Some(resource_id(dlq, &dlq_path)?) };
        out.push(QueueConsumer { queue, max_batch_size, max_batch_timeout_ms, max_retries, dead_letter_queue });
    }
    Ok(out)
}

fn limits(v: &Value) -> Check<Limits> {
    let keys = ["memory_mb", "cpu_ms", "wall_ms", "storage_mb", "rate_rps", "rate_burst", "ops_per_sec", "egress_bytes_per_day", "copies"];
    let m = strict_object(v, "limits", &keys)?;
    // Absent and null are the same thing: not managed.
    let get = |key: &str, lo: i64, hi: i64| -> Check<Option<u64>> {
        match m.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => ranged(v, &join("limits", key), lo, hi).map(Some),
        }
    };
    let memory_mb = get("memory_mb", 8, 4096)?;
    let cpu_ms = get("cpu_ms", 10, 600_000)?;
    let wall_ms = get("wall_ms", 100, 600_000)?;
    let storage_mb = get("storage_mb", 1, 1_048_576)?;
    let rate_rps = get("rate_rps", 0, 1_000_000)?;
    let rate_burst = get("rate_burst", 1, 1_000_000)?;
    if rate_burst.is_some() && rate_rps.is_none() {
        return bad("limits.rate_burst", "is only allowed together with rate_rps");
    }
    let ops_per_sec = get("ops_per_sec", 1, 1_000_000)?;
    let egress_bytes_per_day = get("egress_bytes_per_day", 0, MAX_SAFE)?;
    let copies = get("copies", 0, 0)?;
    Ok(Limits { memory_mb, cpu_ms, wall_ms, storage_mb, rate_rps, rate_burst, ops_per_sec, egress_bytes_per_day, copies })
}

/// Shape only: whether the box opens is decided at apply time, with the host key.
fn secrets(v: &Value) -> Check<Option<Secrets>> {
    if v.is_null() {
        return Ok(None);
    }
    let Some(m) = v.as_object() else { return bad("secrets", "must be null or an object") };
    if m.len() != 1 || !m.contains_key("sealed") {
        return bad("secrets", "must be null or { sealed }");
    }
    let Some(sealed) = m["sealed"].as_str() else { return bad("secrets.sealed", "must be a string") };
    match STANDARD.decode(sealed) {
        Ok(raw) if raw.len() >= crate::seal::MIN_SEALED_BYTES => Ok(Some(Secrets { sealed: sealed.into() })),
        _ => bad("secrets.sealed", "is not a sealed box"),
    }
}

fn placement(v: &Value) -> Check<Placement> {
    let m = strict_object(v, "placement", &["host_id", "generation", "region"])?;
    let host_id = string(field(m, "placement", "host_id")?, "placement.host_id")?;
    if !valid_host_id(host_id) {
        return bad("placement.host_id", "is not a valid host id");
    }
    let generation = ranged(field(m, "placement", "generation")?, "placement.generation", 0, MAX_SAFE)?;
    let region = string(field(m, "placement", "region")?, "placement.region")?;
    if !valid_region(region) {
        return bad("placement.region", "is not a valid region");
    }
    Ok(Placement { host_id: host_id.into(), generation, region: region.into() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Value {
        json!({
            "schema": 1, "app_id": app_id("acct_7f3a", "blog"), "owner": "acct_7f3a", "project": "blog",
            "record_generation": 1, "active": true, "runtime_generation": null,
            "module": { "sha256": "a".repeat(64), "vid": "a".repeat(16), "ref": null }, "module_variants": {},
            "hosts": [], "bindings": [], "services": {}, "crons": [], "queue_consumers": [], "limits": {},
            "secrets": null, "egress_policy_ref": null, "assets_manifest_ref": null,
            "placement": { "host_id": "app-01", "generation": 0, "region": "fsn1" }
        })
    }

    fn with(key: &str, v: Value) -> Value {
        let mut b = base();
        b[key] = v;
        b
    }

    fn path_of(v: Value) -> String {
        validate(&v).unwrap_err().path
    }

    #[test]
    fn base_is_valid_and_round_trips() {
        let r = validate(&base()).unwrap();
        assert_eq!(serde_json::to_value(&r).unwrap(), base());
    }

    #[test]
    fn whole_floats_are_integers_like_in_javascript() {
        let r = validate(&with("record_generation", json!(17.0))).unwrap();
        assert_eq!(r.record_generation, 17);
        assert_eq!(path_of(with("record_generation", json!(1.5))), "record_generation");
        assert_eq!(path_of(with("record_generation", json!(9007199254740992u64))), "record_generation");
        assert_eq!(path_of(with("record_generation", json!(-1))), "record_generation");
        assert_eq!(path_of(with("record_generation", json!("1"))), "record_generation");
    }

    #[test]
    fn schema_is_checked_before_anything_else() {
        let mut v = base();
        v["schema"] = json!(2);
        v["extra"] = json!(1);
        assert_eq!(path_of(v), "schema");
        assert_eq!(path_of(json!({})), "schema");
        assert_eq!(path_of(json!([])), "");
    }

    #[test]
    fn owner_and_project_are_checked_before_app_id() {
        let mut v = base();
        v["owner"] = json!("");
        assert_eq!(path_of(v), "owner");
        let mut v = base();
        v["project"] = json!("Blog");
        assert_eq!(path_of(v), "project");
        // 256 UTF-16 units pass, 257 do not; an astral character counts as two.
        let mut v = base();
        v["owner"] = json!("x".repeat(256));
        v["app_id"] = json!(app_id(&"x".repeat(256), "blog"));
        assert!(validate(&v).is_ok());
        let astral = "\u{1F600}".repeat(129);
        v["owner"] = json!(astral);
        assert_eq!(path_of(v), "owner");
    }

    #[test]
    fn missing_required_fields_are_named() {
        for key in TOP_KEYS.iter().filter(|k| **k != "assets_manifest_ref" && **k != "module_variants") {
            let mut v = base();
            v.as_object_mut().unwrap().remove(*key);
            assert_eq!(path_of(v), *key);
        }
        let mut v = base();
        v["module"].as_object_mut().unwrap().remove("ref");
        assert_eq!(path_of(v), "module.ref");
    }

    #[test]
    fn module_variants_are_optional_keyed_by_abi_and_each_a_module() {
        let mut v = base();
        v.as_object_mut().unwrap().remove("module_variants");
        assert!(validate(&v).unwrap().module_variants.is_empty(), "absent reads as none");
        assert_eq!(serde_json::to_value(validate(&v).unwrap()).unwrap(), base(), "and is written back as an empty object");
        let good = json!({ "12eb3d78": { "sha256": "b".repeat(64), "vid": "b".repeat(16), "ref": null } });
        assert_eq!(validate(&with("module_variants", good)).unwrap().module_variants["12eb3d78"].vid, "b".repeat(16));
        assert_eq!(path_of(with("module_variants", json!([]))), "module_variants");
        assert_eq!(
            path_of(with("module_variants", json!({ "12EB3D78": { "sha256": "b".repeat(64), "vid": "b".repeat(16), "ref": null } }))),
            "module_variants.12EB3D78"
        );
        assert_eq!(
            path_of(with("module_variants", json!({ "12eb3d78": { "sha256": "b".repeat(64), "vid": "c".repeat(16), "ref": null } }))),
            "module_variants.12eb3d78.vid"
        );
        let many: Map<String, Value> =
            (0..5).map(|i| (format!("{i}0000000"), json!({ "sha256": "b".repeat(64), "vid": "b".repeat(16), "ref": null }))).collect();
        assert_eq!(path_of(with("module_variants", Value::Object(many))), "module_variants");
    }

    #[test]
    fn a_host_runs_the_variant_for_its_abi_else_the_primary_unless_the_primary_is_for_another() {
        let variant = json!({ "12eb3d78": { "sha256": "b".repeat(64), "vid": "b".repeat(16), "ref": null } });
        let mut v = base();
        v["module_variants"] = variant.clone();
        let r = validate(&v).unwrap();
        assert_eq!(r.module_for(Some("12eb3d78")).unwrap().vid, "b".repeat(16), "the variant for the daemon's ABI");
        assert_eq!(
            r.module_for(Some("3b9a2392")).unwrap().vid,
            "a".repeat(16),
            "another ABI with no variant: the primary, whose ABI is not known to differ"
        );
        assert_eq!(r.module_for(None).unwrap().vid, "a".repeat(16), "a daemon that does not know its ABI runs the primary");
        v["runtime_generation"] = json!("3b9a2392");
        let r = validate(&v).unwrap();
        assert_eq!(r.module_for(Some("3b9a2392")).unwrap().vid, "a".repeat(16), "the primary, for its own ABI");
        assert_eq!(r.module_for(Some("12eb3d78")).unwrap().vid, "b".repeat(16));
        assert!(r.module_for(Some("aaaaaaaa")).is_none(), "nothing for this ABI: the app waits for a rebuild");
        assert_eq!(r.module_for(None).unwrap().vid, "a".repeat(16));
    }

    #[test]
    fn a_build_id_only_generation_change_keeps_the_same_app_abi_variant_and_a_new_app_abi_needs_one() {
        // Variants and runtime_generation are keyed by the 8-hex app ABI, never by build id: a generation that changes only
        // the build id (same app ABI "12eb3d78") picks the same variant, while a compiler move (another app ABI) waits for one.
        let variant = json!({ "12eb3d78": { "sha256": "b".repeat(64), "vid": "b".repeat(16), "ref": null } });
        let mut v = base();
        v["module_variants"] = variant;
        v["runtime_generation"] = json!("12eb3d78");
        let r = validate(&v).unwrap();
        assert_eq!(r.module_for(Some("12eb3d78")).unwrap().vid, "b".repeat(16), "same app ABI, any build id: the variant");
        assert!(r.module_for(Some("3b9a2392")).is_none(), "another app ABI with no variant waits for a rebuild");
        // A primary module for an older app ABI is never offered to a host of the new app ABI.
        let mut v2 = base();
        v2["runtime_generation"] = json!("12eb3d78");
        let r2 = validate(&v2).unwrap();
        assert_eq!(r2.module_for(Some("12eb3d78")).unwrap().vid, "a".repeat(16), "its own app ABI runs the primary");
        assert!(r2.module_for(Some("aaaaaaaa")).is_none(), "a different app ABI does not run the primary");
    }

    #[test]
    fn the_assets_manifest_ref_is_optional_and_shaped() {
        let mut v = base();
        v.as_object_mut().unwrap().remove("assets_manifest_ref");
        assert_eq!(validate(&v).unwrap().assets_manifest_ref, None, "absent reads as none");
        assert_eq!(serde_json::to_value(validate(&v).unwrap()).unwrap(), base(), "and is written back as null");
        let good = format!("assets/{}", "c".repeat(64));
        assert_eq!(validate(&with("assets_manifest_ref", json!(good))).unwrap().assets_manifest_ref.as_deref(), Some(good.as_str()));
        for bad in [
            json!(5),
            json!(""),
            json!("c".repeat(64)),
            json!(format!("assets/{}", "c".repeat(63))),
            json!(format!("assets/{}", "C".repeat(64))),
            json!(format!("modules/{}", "c".repeat(64))),
        ] {
            assert_eq!(path_of(with("assets_manifest_ref", bad)), "assets_manifest_ref");
        }
    }

    #[test]
    fn bindings_services_and_callees() {
        let svc = |name: &str| json!({ "name": name, "kind": "service", "resource_id": null, "config": {} });
        let mut v = base();
        v["bindings"] = json!([svc("API")]);
        v["services"] = json!({ "API": "api_8a2621b70c5a" });
        // blog's own suffix is 8a2621b70c5a
        assert_eq!(app_id("acct_7f3a", "blog"), "blog_8a2621b70c5a");
        assert!(validate(&v).is_ok());
        v["services"] = json!({ "API": "api_000000000000" });
        assert_eq!(path_of(v.clone()), "services.API");
        v["services"] = json!({ "API": "blog_8a2621b70c5a" });
        assert_eq!(path_of(v.clone()), "services.API");
        v["services"] = json!({ "API": "api_8A2621B70C5A" });
        assert_eq!(path_of(v.clone()), "services.API");
        v["services"] = json!({});
        assert_eq!(path_of(v.clone()), "bindings[0]");
        v["services"] = json!({ "API": "api_8a2621b70c5a", "KV": "api_8a2621b70c5a" });
        assert_eq!(path_of(v), "services.KV");
    }

    #[test]
    fn binding_rules() {
        let b = |name: &str, kind: &str, res: Value| json!({ "name": name, "kind": kind, "resource_id": res, "config": {} });
        assert_eq!(path_of(with("bindings", json!([b("1x", "kv", json!("a"))]))), "bindings[0].name");
        assert_eq!(path_of(with("bindings", json!([b("A", "kv", json!("a")), b("A", "d1", json!("b"))]))), "bindings[1].name");
        assert_eq!(path_of(with("bindings", json!([b("A", "nope", json!(null))]))), "bindings[0].kind");
        assert_eq!(path_of(with("bindings", json!([b("A", "queue", json!(null))]))), "bindings[0].resource_id");
        assert_eq!(path_of(with("bindings", json!([b("A", "kv", json!("Up"))]))), "bindings[0].resource_id");
        assert!(validate(&with("bindings", json!([b("A", "assets", json!(null))]))).is_ok());
        let mut extra = b("A", "kv", json!("a"));
        extra["x"] = json!(1);
        assert_eq!(path_of(with("bindings", json!([extra]))), "bindings[0].x");
    }

    #[test]
    fn limits_rules() {
        let l = |v: Value| path_of(with("limits", v));
        assert_eq!(l(json!({ "memory_mb": 128.5 })), "limits.memory_mb");
        assert_eq!(l(json!({ "memory_mb": 7 })), "limits.memory_mb");
        assert_eq!(l(json!({ "rate_burst": 5 })), "limits.rate_burst");
        assert_eq!(l(json!({ "rate_burst": 5, "rate_rps": null })), "limits.rate_burst");
        assert_eq!(l(json!({ "nope": 1 })), "limits.nope");
        assert_eq!(l(json!(null)), "limits");
        let r = validate(&with(
            "limits",
            json!({ "memory_mb": null, "rate_rps": 0, "rate_burst": 1, "egress_bytes_per_day": 9007199254740991u64 }),
        ))
        .unwrap();
        assert_eq!((r.memory_mb(), r.limits.rate_rps, r.limits.egress_bytes_per_day), (None, Some(0), Some(MAX_SAFE as u64)));
    }

    impl AppRecord {
        fn memory_mb(&self) -> Option<u64> {
            self.limits.memory_mb
        }
    }

    #[test]
    fn hosts_crons_and_queues() {
        assert_eq!(path_of(with("hosts", json!(["a.com", "A.com"]))), "hosts[1]");
        assert_eq!(path_of(with("hosts", json!(["a.com", "a.com"]))), "hosts[1]");
        assert_eq!(path_of(with("crons", json!(["* * * *"]))), "crons[0]");
        assert_eq!(path_of(with("crons", json!(["*  * * * *"]))), "crons[0]");
        assert_eq!(path_of(with("crons", json!(["* * * * $"]))), "crons[0]");
        let q = json!({ "queue": "q1", "max_batch_size": 0, "max_batch_timeout_ms": 0, "max_retries": 0, "dead_letter_queue": null });
        assert_eq!(path_of(with("queue_consumers", json!([q]))), "queue_consumers[0].max_batch_size");
    }

    #[test]
    fn secrets_shape() {
        assert_eq!(path_of(with("secrets", json!({ "plain": {} }))), "secrets");
        assert_eq!(path_of(with("secrets", json!({ "sealed": "AAAA", "x": 1 }))), "secrets");
        assert_eq!(path_of(with("secrets", json!("x"))), "secrets");
        assert_eq!(path_of(with("secrets", json!({ "sealed": 5 }))), "secrets.sealed");
        assert_eq!(path_of(with("secrets", json!({ "sealed": "AAAA" }))), "secrets.sealed");
        let unpadded = STANDARD.encode([1u8; 50]).trim_end_matches('=').to_string();
        assert_eq!(path_of(with("secrets", json!({ "sealed": unpadded }))), "secrets.sealed");
        assert!(validate(&with("secrets", json!({ "sealed": STANDARD.encode([1u8; 49]) }))).is_ok());
    }

    #[test]
    fn placement_rules() {
        let p = |g: Value| with("placement", json!({ "host_id": "app-01", "generation": g, "region": "fsn1" }));
        assert!(validate(&p(json!(0))).is_ok());
        assert_eq!(path_of(p(json!(-1))), "placement.generation");
        assert_eq!(path_of(with("placement", json!({ "host_id": "-a", "generation": 0, "region": "x" }))), "placement.host_id");
        assert_eq!(path_of(with("placement", json!({ "host_id": "a", "generation": 0, "region": "X" }))), "placement.region");
    }
}
