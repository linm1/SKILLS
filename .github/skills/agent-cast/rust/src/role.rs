//! Turns one role (the skill's default, maybe overridden by a roles.yaml line) into provider, model, options.

use crate::casting::{text, Casting};
use crate::catalog::{Catalog, Model};
use crate::model_id;
use crate::roles_file::{error, worker_name, RoleLine, MAX_WORKERS};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

#[derive(Clone)]
pub struct Target {
    pub provider: String,
    pub model: String,
    pub options: Vec<(String, String)>,
}

pub type Resolved = Result<Target, String>;

pub fn to_json(resolved: &Resolved) -> Value {
    match resolved {
        Err(message) => json!({ "error": message }),
        Ok(t) => {
            let mut out = json!({"providerInstanceId": t.provider, "model": t.model});
            if !t.options.is_empty() {
                let options: Map<String, Value> = t
                    .options
                    .iter()
                    .map(|(k, v)| (k.clone(), json!(v)))
                    .collect();
                out["options"] = Value::Object(options);
            }
            out
        }
    }
}

/// An option as the model must support it; `optional` drops an unsupported one instead of failing.
fn supported(
    model: &Model,
    id: &str,
    value: &str,
    optional: bool,
    label: &str,
) -> Result<Option<(String, String)>, String> {
    let Some(option) = model.options.iter().find(|o| o.id == id) else {
        return if optional {
            Ok(None)
        } else {
            Err(format!("option \"{id}\" is not supported by {label}"))
        };
    };
    match &option.values {
        Some(values) if !values.iter().any(|v| v == value) => {
            if optional {
                Ok(None)
            } else {
                Err(format!(
                    "option value \"{value}\" for \"{id}\" is not in [{}] on {label}",
                    values.join(", ")
                ))
            }
        }
        _ => Ok(Some((id.into(), value.into()))),
    }
}

/// The default family and options, or a defaults.md pin in its place.
pub fn resolve_default(
    catalog: &Catalog,
    provider: &str,
    family: &str,
    options: &[(String, String)],
    pin: Option<&str>,
    optional: bool,
) -> Resolved {
    if pin.is_none() && catalog.unreadable(provider) {
        return Err(format!(
            "T3's list for \"{provider}\" could not be read, so the family \"{family}\" cannot be resolved; write the exact model name in roles.yaml"
        ));
    }
    let listed = catalog
        .providers
        .get(provider)
        .ok_or_else(|| format!("provider \"{provider}\" is not in the catalog"))?;
    if listed.blocked.is_some() {
        return Err(format!("provider \"{provider}\" cannot run child tasks"));
    }
    let ids = catalog.model_ids(provider);
    let list = || {
        if ids.is_empty() {
            "(none)".to_string()
        } else {
            ids.join(", ")
        }
    };
    let id = match pin {
        Some(pin) => ids.contains(&pin).then_some(pin).ok_or_else(|| {
            format!(
                "{provider}: pinned model \"{pin}\" is not listed; listed: {}",
                list()
            )
        })?,
        None => model_id::newest(family, ids.iter().copied()).ok_or_else(|| {
            format!(
                "{provider}: no model of family \"{family}\" is listed; listed: {}",
                list()
            )
        })?,
    };
    let model = listed
        .models
        .iter()
        .find(|m| m.id == id)
        .expect("id comes from this list");
    let label = format!("{provider}/{id}");
    let mut chosen = Vec::new();
    for (option, value) in options {
        chosen.extend(supported(model, option, value, optional, &label)?);
    }
    Ok(Target {
        provider: provider.into(),
        model: id.into(),
        options: chosen,
    })
}

/// The provider written as a T3 instance id, a casting.json alias or its display name, in that
/// order: a provider added to T3 later must not take over a name that is already in use.
pub fn find_provider(
    written: &str,
    catalog: &Catalog,
    casting: &Casting,
) -> Result<String, (String, String)> {
    let same = |other: &str| other.to_lowercase() == written.to_lowercase();
    let mut ids: Vec<&str> = catalog
        .providers
        .keys()
        .chain(&catalog.broken)
        .map(String::as_str)
        .collect();
    for id in casting.subscription_ids() {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if let Some(id) = ids.iter().find(|id| same(id)) {
        return Ok((*id).into());
    }
    if let Some(id) = ids
        .iter()
        .find(|id| casting.aliases(id).iter().any(|a| same(a)))
    {
        return Ok((*id).into());
    }
    let named: Vec<&str> = catalog
        .providers
        .iter()
        .filter(|(_, p)| p.name.as_deref().is_some_and(same))
        .map(|(id, _)| id.as_str())
        .collect();
    match named[..] {
        [id] => return Ok(id.into()),
        [] => {}
        _ => {
            return Err((
                format!("provider \"{written}\" is the display name of more than one provider"),
                named.join(", "),
            ))
        }
    }
    // Without T3's list there is nothing to check the name against.
    if catalog.empty_t3 {
        return Ok(written.into());
    }
    Err((
        format!("unknown provider \"{written}\""),
        provider_names(catalog, casting),
    ))
}

/// The names besides the id that roles.yaml may use for this provider.
pub fn other_names<'a>(id: &str, catalog: &'a Catalog, casting: &'a Casting) -> Vec<&'a str> {
    let shown = catalog.providers.get(id).and_then(|p| p.name.as_deref());
    shown
        .into_iter()
        .filter(|n| *n != id)
        .chain(casting.aliases(id))
        .filter(|n| find_provider(n, catalog, casting).is_ok_and(|found| found == id))
        .collect()
}

fn provider_names(catalog: &Catalog, casting: &Casting) -> String {
    let names: Vec<String> = catalog
        .providers
        .iter()
        .filter(|(_, p)| p.blocked.is_none())
        .map(|(id, _)| {
            let also = other_names(id, catalog, casting);
            if also.is_empty() {
                id.clone()
            } else {
                format!("{id} ({})", also.join(", "))
            }
        })
        .collect();
    names.join(", ")
}

/// Whether the line asks for anything other than what the default already says.
pub fn customised(role: &Value, line: &RoleLine, catalog: &Catalog, casting: &Casting) -> bool {
    let provider = line.fields.get("provider").is_some_and(|f| {
        find_provider(&f.value, catalog, casting)
            .map_or(true, |id| id != text(role, "providerInstanceId"))
    });
    let model = line
        .fields
        .get("model")
        .is_some_and(|f| !f.value.eq_ignore_ascii_case(text(role, "family")));
    let effort = line
        .fields
        .get("effort")
        .is_some_and(|f| match casting.default_effort(role) {
            Some((_, value)) => !f.value.eq_ignore_ascii_case(value),
            None => !f.value.eq_ignore_ascii_case("default"),
        });
    provider || model || effort
}

/// casting.json's effort option if the model has it, else the first one whose id looks like effort.
pub fn effort_choice<'a>(
    model: &'a Model,
    provider: &str,
    casting: &Casting,
) -> Option<(&'a str, &'a [String])> {
    let usable = || {
        model
            .options
            .iter()
            .filter_map(|o| Some((o.id.as_str(), o.values.as_deref()?)))
    };
    usable()
        .find(|(id, _)| Some(*id) == casting.effort_option(provider))
        .or_else(|| usable().find(|(id, _)| casting.hinted(id)))
}

/// The role a roles.yaml line is read against. worker_2 and worker_3 have no default of their own:
/// theirs is `worker` as written, its roles.yaml line over the default, never a pin.
pub fn base_role(
    name: &str,
    lines: &BTreeMap<String, RoleLine>,
    catalog: &Catalog,
    casting: &Casting,
) -> Value {
    if !(2..=MAX_WORKERS).any(|n| worker_name(n) == name) {
        return casting.role(name).clone();
    }
    let worker = casting.role("worker");
    let line = lines.get("worker");
    let written = |key: &str| Some(line?.fields.get(key)?.value.as_str());
    let provider = written("provider").map_or(
        text(worker, "providerInstanceId").to_string(),
        // A wrong name is the worker line's error; here it just is not listed.
        |p| find_provider(p, catalog, casting).unwrap_or_else(|_| p.into()),
    );
    let family = written("model").unwrap_or(text(worker, "family"));
    let effort = written("effort")
        .or_else(|| casting.default_effort(worker).map(|(_, value)| value))
        .filter(|e| !e.eq_ignore_ascii_case("default"));
    let mut role = json!({"providerInstanceId": provider, "family": family});
    if let Some(effort) = effort {
        let option = casting.effort_option(&provider).unwrap_or("effort");
        role["options"] = json!({ option: effort });
    }
    role
}

/// Resolves a role that roles.yaml gives at least one field for; `role` is its `base_role`.
pub fn resolve_line(
    name: &str,
    role: &Value,
    line: &RoleLine,
    catalog: &Catalog,
    casting: &Casting,
    warnings: &mut Vec<String>,
) -> Resolved {
    let fail =
        |number: usize, what: String, valid: String| error(number, Some(name), &what, &valid);
    let field = |key: &str| line.fields.get(key);
    let at = |key: &str| field(key).map_or(line.line, |f| f.line);
    let default_provider = text(role, "providerInstanceId");
    let provider = match field("provider") {
        Some(f) => find_provider(&f.value, catalog, casting)
            .map_err(|(what, valid)| fail(f.line, what, valid))?,
        None => default_provider.to_string(),
    };
    let listed_ids = || {
        let ids = catalog.model_ids(&provider);
        if ids.is_empty() {
            "(no models listed)".to_string()
        } else {
            ids.join(", ")
        }
    };
    let changed = provider != default_provider;
    if changed && field("model").is_none() {
        return Err(fail(
            at("provider"),
            format!("provider changed to \"{provider}\" without a model"),
            listed_ids(),
        ));
    }
    let wanted = field("model").map_or(text(role, "family"), |f| f.value.as_str());
    let exact = !model_id::parse(wanted).version.is_empty();
    let effort = field("effort").map(|f| f.value.as_str());
    let default_effort = casting.default_effort(role).map(|(_, value)| value);

    if catalog.unreadable(&provider) {
        if !exact {
            return Err(fail(
                at("model"),
                format!(
                    "T3's list for \"{provider}\" could not be read, so the family \"{wanted}\" cannot be resolved"
                ),
                "the exact model name, written in roles.yaml".into(),
            ));
        }
        let prefix = format!("roles.yaml line {}: role \"{name}\":", line.line);
        warnings.push(format!(
            "{prefix} T3's list for \"{provider}\" could not be read, so nothing was checked"
        ));
        let mut options = Vec::new();
        if let Some(value) = effort
            .or(default_effort)
            .filter(|v| !v.eq_ignore_ascii_case("default"))
        {
            match casting.effort_option(&provider) {
                Some(id) => options.push((id.to_string(), value.to_string())),
                None => warnings.push(format!(
                    "{prefix} no effort option is known for \"{provider}\", so effort is left out"
                )),
            }
        }
        return Ok(Target {
            provider,
            model: wanted.into(),
            options,
        });
    }

    let Some(listed) = catalog.providers.get(&provider) else {
        return Err(fail(
            at("provider"),
            format!("provider \"{provider}\" is not in T3's list"),
            provider_names(catalog, casting),
        ));
    };
    if let Some(reason) = &listed.blocked {
        return Err(fail(
            at("provider"),
            format!("provider \"{provider}\" {reason}"),
            provider_names(catalog, casting),
        ));
    }
    let ids = listed.models.iter().map(|m| m.id.as_str());
    let same_id = |m: &&str| m.to_lowercase() == wanted.to_lowercase();
    let found = if exact {
        ids.clone().find(same_id)
    } else {
        model_id::newest(wanted, ids.clone()).or_else(|| ids.clone().find(same_id))
    };
    let Some(id) = found else {
        let kind = if exact { "model" } else { "model family" };
        return Err(fail(
            at("model"),
            format!("{kind} \"{wanted}\" is not listed by \"{provider}\""),
            listed_ids(),
        ));
    };
    let model = listed
        .models
        .iter()
        .find(|m| m.id == id)
        .expect("id comes from this list");
    let choice = effort_choice(model, &provider, casting);
    let offered = |value: &str| {
        let (option, values) = choice?;
        let listed = values.iter().find(|v| v.eq_ignore_ascii_case(value))?;
        Some((option.to_string(), listed.clone()))
    };
    let mut options = Vec::new();
    match effort {
        Some(value) if value.eq_ignore_ascii_case("default") => {}
        Some(value) => match offered(value) {
            Some(option) => options.push(option),
            None => {
                let (what, valid) = match choice {
                    Some((_, values)) => (
                        format!("effort \"{value}\" is not offered by {id}"),
                        format!("{}, default", values.join(", ")),
                    ),
                    None => (
                        format!("{id} has no effort option, so effort \"{value}\" cannot be set"),
                        "default".into(),
                    ),
                };
                return Err(fail(at("effort"), what, valid));
            }
        },
        None => {
            if let Some(value) = default_effort {
                match offered(value) {
                    Some(option) => options.push(option),
                    None => warnings.push(format!(
                        "roles.yaml line {}: role \"{name}\": {id} does not offer effort \"{value}\", so no effort option is sent",
                        line.line
                    )),
                }
            }
        }
    }
    Ok(Target {
        provider,
        model: id.into(),
        options,
    })
}
