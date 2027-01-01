//! Independence rules that a cast weakens. The cast is still followed.

use crate::casting::{entries, strings, Casting};
use crate::role::Target;
use crate::roles_file::{worker_name, MAX_WORKERS};
use std::collections::{BTreeMap, BTreeSet};

pub struct Lead {
    pub provider: String,
    pub model: Option<String>,
}

pub fn independence(
    casting: &Casting,
    roles: &BTreeMap<String, Target>,
    customised: &BTreeSet<String>,
    pinned: &BTreeSet<String>,
    lead_flag: Option<&Lead>,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut warn = |message: String, names: &[&str]| {
        let source = if names.iter().any(|n| pinned.contains(*n)) {
            "following defaults.md"
        } else if names.iter().any(|n| customised.contains(*n)) {
            "following roles.yaml"
        } else {
            "skill default: ask the user before using it"
        };
        out.push(format!("{message}; {source}"));
    };
    // `worker` and the written worker_N; a copy of worker is not in `roles`, so it warns once.
    let workers = || {
        (1..=MAX_WORKERS)
            .map(worker_name)
            .filter_map(|name| roles.get(&name).map(|target| (name, target)))
    };
    let lead_role = roles.get("lead");
    // With --lead the lead role is not what the others are compared with.
    let lead_name = if lead_flag.is_some() { "" } else { "lead" };
    let lead = match lead_flag {
        Some(flag) => Some((
            flag.provider.as_str(),
            flag.model.as_deref().or_else(|| {
                lead_role
                    .filter(|r| r.provider == flag.provider)
                    .map(|r| r.model.as_str())
            }),
        )),
        None => lead_role.map(|r| (r.provider.as_str(), Some(r.model.as_str()))),
    };
    if let (Some(flag), Some(role)) = (lead_flag, lead_role) {
        let same_model = flag
            .model
            .as_ref()
            .is_none_or(|m| m.eq_ignore_ascii_case(&role.model));
        if flag.provider != role.provider || !same_model {
            let given = flag
                .model
                .as_ref()
                .map_or(flag.provider.clone(), |m| format!("{}/{m}", flag.provider));
            warn(
                format!(
                    "--lead {given} differs from role \"lead\" ({}/{}): lead does not change a running thread, so independence from the lead is judged against --lead",
                    role.provider, role.model
                ),
                &["lead"],
            );
        }
    }
    if let Some((provider, model)) = lead {
        for name in strings(&casting.0["independence"]["differsFromLead"]) {
            if roles.get(name).is_some_and(|r| r.provider == provider) {
                warn(
                    format!("role \"{name}\" is on {provider}, the same provider as the lead: this weakens the rule that it differs from the lead"),
                    &[name, lead_name],
                );
            }
        }
        for (worker_role, worker) in workers() {
            if worker.provider == provider
                && model.is_some_and(|m| m.eq_ignore_ascii_case(&worker.model))
            {
                warn(
                    format!(
                        "roles \"{worker_role}\" and \"lead\" use the same {provider} model ({}): this weakens the independence of the build from the lead",
                        worker.model
                    ),
                    &[&worker_role, lead_name],
                );
            }
        }
    }
    for (worker_role, worker) in workers() {
        for name in strings(&casting.0["independence"]["differsFromWorker"]) {
            if roles
                .get(name)
                .is_some_and(|r| r.provider == worker.provider)
            {
                warn(
                    format!(
                        "role \"{name}\" is on {}, the same provider as role \"{worker_role}\": this weakens the rule that it differs from the worker",
                        worker.provider
                    ),
                    &[name, &worker_role],
                );
            }
        }
    }
    for (_, scene) in entries(&casting.0["scenes"]) {
        let names = strings(&scene["parallelTargetRoles"]);
        let providers: Vec<&str> = names
            .iter()
            .filter_map(|n| roles.get(*n))
            .map(|r| r.provider.as_str())
            .collect();
        if providers.len() > 1 && providers.iter().all(|p| *p == providers[0]) {
            warn(
                format!(
                    "parallel scouts \"{}\" are all on {}: this weakens the rule that parallel scouts use different subscriptions",
                    names.join("\" and \""),
                    providers[0]
                ),
                &names,
            );
        }
    }
    out
}
