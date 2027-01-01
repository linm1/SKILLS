//! The `resolve` command. Precedence: defaults.md scene pin > roles.yaml role > roles.example.yaml.

use crate::casting::{entries, strings, text, Casting};
use crate::catalog::{self, Catalog};
use crate::role::{self, Resolved, Target};
use crate::roles_file::{self, worker_name, RolesFile, MAX_WORKERS};
use crate::warnings::{independence, Lead};
use crate::{drift, Paths};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::path::Path;

const SCENES_WITH_PINS: [&str; 7] = ["plan", "check", "work", "review", "ask", "scout", "options"];

struct Pin {
    provider: String,
    model: String,
}

/// `scene: provider/model` lines of defaults.md.
fn pins(defaults: &str, casting: &Casting) -> BTreeMap<String, Pin> {
    let mut pins = BTreeMap::new();
    for line in defaults.trim_start_matches('\u{feff}').lines() {
        let Some((scene, rest)) = line.split_once(':') else {
            continue;
        };
        let scene = scene.trim();
        if !SCENES_WITH_PINS.contains(&scene) || casting.0["scenes"][scene].is_null() {
            continue;
        }
        let value = rest.split_whitespace().next().unwrap_or("");
        if let Some((provider, model)) = value.split_once('/').filter(|(p, _)| !p.is_empty()) {
            pins.insert(
                scene.to_string(),
                Pin {
                    provider: provider.into(),
                    model: model.into(),
                },
            );
        }
    }
    pins
}

/// False only when nothing is there. A link to a place that is offline counts as present, so that
/// reading it fails instead of the user's file being ignored; so does a file in such a folder.
pub fn present(file: &Path) -> bool {
    match std::fs::symlink_metadata(file) {
        Err(e) if e.kind() == ErrorKind::NotFound => {
            file.parent().is_some_and(|p| present(p) && !p.exists())
        }
        _ => true,
    }
}

/// A file named on the command line must be readable; a default file may be absent.
pub fn read_file(named: Option<&str>, default: &Path) -> Result<Option<String>, String> {
    let file = named.map_or(default, Path::new);
    if named.is_none() && !present(file) {
        return Ok(None);
    }
    std::fs::read_to_string(file).map(Some).map_err(|e| {
        format!(
            "cannot read {} (it must be a UTF-8 text file): {e}",
            file.display()
        )
    })
}

/// roles.yaml from `--roles` or the default place; a missing default file is an empty one.
pub fn read_roles(
    named: Option<&str>,
    paths: &Paths,
    casting: &Casting,
) -> Result<RolesFile, String> {
    let default = paths.config().join("roles.yaml");
    let other = paths.config().join("roles.yml");
    if named.is_none() && !present(&default) && present(&other) {
        return Err(format!(
            "found {} but no roles.yaml: rename it to roles.yaml",
            other.display()
        ));
    }
    Ok(read_file(named, &default)?
        .map(|text| roles_file::parse(&text, casting))
        .unwrap_or_default())
}

#[derive(Default)]
pub struct Roles {
    pub resolved: BTreeMap<String, Resolved>,
    /// The written worker_2 and worker_3 lines; not part of the output's `roles`.
    pub extra: BTreeMap<String, Resolved>,
    pub customised: BTreeSet<String>,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

/// `own` checks roles that keep the skill's choice, `live` checks the ones roles.yaml customised.
pub fn resolve_roles(casting: &Casting, file: &RolesFile, own: &Catalog, live: &Catalog) -> Roles {
    let mut roles = Roles::default();
    for name in casting.role_names() {
        let role = casting.role(name);
        let resolved = if let Some(line) = file.roles.get(name) {
            let custom = role::customised(role, line, live, casting);
            if custom {
                roles.customised.insert(name.into());
            }
            let catalog = if custom { live } else { own };
            let resolved =
                role::resolve_line(name, role, line, catalog, casting, &mut roles.warnings);
            if let Err(message) = &resolved {
                roles.errors.push(message.clone());
            }
            resolved
        } else {
            let resolved = role::resolve_default(
                own,
                text(role, "providerInstanceId"),
                text(role, "family"),
                &options_of(&role["options"]),
                None,
                false,
            );
            if let Err(message) = &resolved {
                roles.errors.push(format!("roles.{name}: {message}"));
            }
            resolved
        };
        roles.resolved.insert(name.into(), resolved);
    }
    for name in (2..=MAX_WORKERS).map(worker_name) {
        let Some(line) = file.roles.get(&name) else {
            continue;
        };
        // Only the user writes these lines.
        roles.customised.insert(name.clone());
        // An empty line is `worker` as written: nothing new to resolve or report.
        if line.fields.is_empty() {
            continue;
        }
        let role = role::base_role(&name, &file.roles, live, casting);
        let resolved = role::resolve_line(&name, &role, line, live, casting, &mut roles.warnings);
        if let Err(message) = &resolved {
            roles.errors.push(message.clone());
        }
        roles.extra.insert(name, resolved);
    }
    roles
}

fn options_of(options: &Value) -> Vec<(String, String)> {
    entries(options)
        .filter_map(|(id, v)| Some((id.clone(), v.as_str()?.to_string())))
        .collect()
}

/// A pin starts from the default role, never from the roles.yaml one.
fn pinned(casting: &Casting, catalog: &Catalog, role: &Value, pin: &Pin) -> Resolved {
    let elsewhere = pin.provider != text(role, "providerInstanceId");
    let options = if elsewhere {
        casting
            .effort_option(&pin.provider)
            .zip(casting.default_effort(role))
            .map(|(id, (_, value))| vec![(id.to_string(), value.to_string())])
            .unwrap_or_default()
    } else {
        options_of(&role["options"])
    };
    role::resolve_default(
        catalog,
        &pin.provider,
        text(role, "family"),
        &options,
        Some(&pin.model),
        elsewhere,
    )
}

struct Scenes<'a> {
    casting: &'a Casting,
    catalog: &'a Catalog,
    roles: &'a Roles,
    file: &'a RolesFile,
    lead: &'a str,
    errors: Vec<String>,
    warnings: Vec<String>,
}

impl Scenes<'_> {
    fn check(&mut self, label: String, resolved: Resolved) -> Value {
        // A roles.yaml line is reported once, by its role.
        if let Some(message) = resolved.as_ref().err() {
            if !self.roles.errors.contains(message) {
                self.errors.push(format!("{label}: {message}"));
            }
        }
        role::to_json(&resolved)
    }

    fn pin_over(&mut self, scene: &str, pin: &Pin, role: &str) {
        if !self.roles.customised.contains(role) {
            return;
        }
        let line = self.file.roles[role].line;
        let chosen = match &self.roles.resolved[role] {
            Ok(t) => format!("{}/{}", t.provider, t.model),
            Err(_) => "unresolved".into(),
        };
        self.warnings.push(format!(
            "defaults.md pins scene \"{scene}\" to {}/{}, which overrides roles.yaml line {line}: role \"{role}\" ({chosen})",
            pin.provider, pin.model
        ));
    }

    fn scene(&mut self, name: &str, scene: &Value, pin: Option<&Pin>) -> Value {
        let casting = self.casting;
        let parallel = strings(&scene["parallelTargetRoles"]);
        if let Some(pin) =
            pin.filter(|p| scene["independence"] == "cross-provider" && p.provider == self.lead)
        {
            let message = format!(
                "pin {}/{} puts a cross-provider scene on the lead's provider; this breaks G1, so the user must agree first",
                pin.provider, pin.model
            );
            return self.check(format!("scenes.{name}"), Err(message));
        }
        if parallel.is_empty() {
            let target = text(scene, "targetRole");
            let resolved = match pin {
                Some(pin) => {
                    self.pin_over(name, pin, target);
                    pinned(casting, self.catalog, casting.role(target), pin)
                }
                None => self.roles.resolved[target].clone(),
            };
            return self.check(format!("scenes.{name}"), resolved);
        }
        let on_pin = |role: &str| {
            pin.is_some_and(|p| p.provider == text(casting.role(role), "providerInstanceId"))
        };
        let hit = parallel.iter().any(|r| on_pin(r));
        let targets: Vec<Value> = parallel
            .iter()
            .enumerate()
            .map(|(i, target)| {
                let resolved = match pin {
                    Some(pin) if !hit => Err(format!(
                        "pin {}/{} matches no parallel target",
                        pin.provider, pin.model
                    )),
                    Some(pin) if on_pin(target) => {
                        self.pin_over(name, pin, target);
                        pinned(casting, self.catalog, casting.role(target), pin)
                    }
                    _ => self.roles.resolved[*target].clone(),
                };
                self.check(format!("scenes.{name}[{i}]"), resolved)
            })
            .collect();
        Value::Array(targets)
    }
}

/// Every role a scene names must exist, or resolving it would have nothing to read.
fn check_targets(casting: &Casting) -> Result<(), String> {
    for (name, scene) in entries(&casting.0["scenes"]) {
        let mut targets = strings(&scene["parallelTargetRoles"]);
        if targets.is_empty() {
            targets.push(text(scene, "targetRole"));
        }
        if let Some(missing) = targets.into_iter().find(|t| casting.role(t).is_null()) {
            return Err(format!(
                "casting.json scene \"{name}\" names unknown role \"{missing}\""
            ));
        }
    }
    Ok(())
}

/// What each role runs as once the pins of defaults.md apply, and the roles that a pin changed.
/// A role that some scene still uses as written stays as written.
fn dispatched(
    casting: &Casting,
    roles: &Roles,
    scenes: &Map<String, Value>,
) -> (BTreeMap<String, Target>, BTreeSet<String>) {
    let mut used: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
    for (name, scene) in entries(&casting.0["scenes"]) {
        let parallel = strings(&scene["parallelTargetRoles"]);
        if parallel.is_empty() {
            let role = text(scene, "targetRole");
            used.entry(role).or_default().push(&scenes[name]);
        }
        for (i, role) in parallel.into_iter().enumerate() {
            used.entry(role).or_default().push(&scenes[name][i]);
        }
    }
    let (mut working, mut pinned) = (BTreeMap::new(), BTreeSet::new());
    for (name, resolved) in &roles.resolved {
        let written = role::to_json(resolved);
        let target = match used.get(name.as_str()) {
            Some(targets) if !targets.contains(&&written) => {
                pinned.insert(name.clone());
                targets
                    .iter()
                    .find(|t| t["error"].is_null())
                    .map(|t| Target {
                        provider: text(t, "providerInstanceId").into(),
                        model: text(t, "model").into(),
                        options: options_of(&t["options"]),
                    })
            }
            _ => resolved.as_ref().ok().cloned(),
        };
        if let Some(target) = target {
            working.insert(name.clone(), target);
        }
    }
    (working, pinned)
}

pub struct Args<'a> {
    pub capabilities: Option<&'a str>,
    pub roles: Option<&'a str>,
    pub defaults: Option<&'a str>,
    pub lead: Option<&'a str>,
}

struct Report {
    roles: Map<String, Value>,
    scenes: Map<String, Value>,
    workers: Vec<Value>,
    warnings: Vec<String>,
    errors: Vec<String>,
}

/// Err means nothing may be dispatched: roles and scenes stay empty. A role that is written
/// correctly but cannot run is an error on that role only.
fn resolve(args: &Args, paths: &Paths) -> Result<Report, Vec<String>> {
    let stop = |message: String| vec![message];
    let drift = drift::installed(&paths.root, paths);
    if !drift.is_empty() {
        return Err(drift);
    }
    let casting = Casting::load(&paths.root).map_err(stop)?;
    check_targets(&casting).map_err(stop)?;
    let catalog = match args.capabilities {
        Some(file) => catalog::from_capabilities(Path::new(file)).map_err(stop)?,
        None => catalog::from_t3(&paths.t3),
    };
    let file = read_roles(args.roles, paths, &casting).map_err(stop)?;
    if !file.errors.is_empty() {
        return Err(file.errors);
    }
    let defaults = read_file(args.defaults, &paths.config().join("defaults.md")).map_err(stop)?;
    let pins = pins(&defaults.unwrap_or_default(), &casting);
    let lead = match args.lead {
        None => None,
        Some(written) => {
            let (provider, model) = match written.split_once('/') {
                Some((provider, model)) => (provider, Some(model.to_string())),
                None => (written, None),
            };
            let provider = role::find_provider(provider, &catalog, &casting)
                .map_err(|(what, valid)| stop(format!("--lead: {what}; valid: {valid}")))?;
            Some(Lead { provider, model })
        }
    };

    let roles = resolve_roles(&casting, &file, &catalog, &catalog);
    let lead_role = roles.resolved.get("lead").and_then(|r| r.as_ref().ok());
    let lead_provider = match (&lead, lead_role) {
        (Some(flag), _) => flag.provider.as_str(),
        (None, Some(role)) => role.provider.as_str(),
        (None, None) => text(casting.role("lead"), "providerInstanceId"),
    };
    let mut scenes = Scenes {
        casting: &casting,
        catalog: &catalog,
        roles: &roles,
        file: &file,
        lead: lead_provider,
        errors: Vec::new(),
        warnings: Vec::new(),
    };
    let out_scenes: Map<String, Value> = entries(&casting.0["scenes"])
        .map(|(name, scene)| (name.clone(), scenes.scene(name, scene, pins.get(name))))
        .collect();
    // A worker without its own line runs as the `work` scene does, so a pin counts for it too.
    let workers = out_scenes.get("work").map_or_else(Vec::new, |work| {
        (1..=file.workers())
            .map(|n| {
                let name = worker_name(n);
                match roles.extra.get(&name) {
                    Some(own) => role::to_json(own),
                    // An empty worker_N line is `worker` as written, so without its pin.
                    None if n > 1 && file.roles.contains_key(&name) => {
                        role::to_json(&roles.resolved["worker"])
                    }
                    None => work.clone(),
                }
            })
            .collect()
    });
    let (mut working, pinned_roles) = dispatched(&casting, &roles, &out_scenes);
    for (name, resolved) in &roles.extra {
        if let Ok(target) = resolved {
            working.insert(name.clone(), target.clone());
        }
    }
    // A pin may have moved `worker` away from what an empty line still runs on.
    if pinned_roles.contains("worker") {
        if let Some(Ok(target)) = roles.resolved.get("worker") {
            for (name, _) in file.roles.iter().filter(|(_, l)| l.fields.is_empty()) {
                working.insert(name.clone(), target.clone());
            }
        }
    }
    let mut warnings = roles.warnings.clone();
    warnings.append(&mut scenes.warnings);
    warnings.extend(independence(
        &casting,
        &working,
        &roles.customised,
        &pinned_roles,
        lead.as_ref(),
    ));
    let mut errors = roles.errors.clone();
    errors.append(&mut scenes.errors);
    let out_roles = roles
        .resolved
        .iter()
        .map(|(name, r)| (name.clone(), role::to_json(r)))
        .collect();
    Ok(Report {
        roles: out_roles,
        scenes: out_scenes,
        workers,
        warnings,
        errors,
    })
}

pub fn command(args: &Args, paths: &Paths) -> i32 {
    let report = resolve(args, paths).unwrap_or_else(|errors| Report {
        roles: Map::new(),
        scenes: Map::new(),
        workers: Vec::new(),
        warnings: Vec::new(),
        errors,
    });
    for warning in &report.warnings {
        eprintln!("WARNING: {warning}");
    }
    for message in &report.errors {
        eprintln!("ERROR: {message}");
    }
    let ok = report.errors.is_empty();
    let out = json!({"ok": ok, "roles": report.roles, "scenes": report.scenes, "workers": report.workers, "warnings": report.warnings, "errors": report.errors});
    crate::print_json(&out);
    i32::from(!ok)
}
