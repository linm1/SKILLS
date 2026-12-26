//! Which providers, models and option values exist: from T3's files or an orchestrator_capabilities file.

use crate::casting::{strings, text};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub struct Choice {
    pub id: String,
    pub values: Option<Vec<String>>,
}

pub struct Model {
    pub id: String,
    pub options: Vec<Choice>,
}

#[derive(Default)]
pub struct Provider {
    pub name: Option<String>,
    /// Why this provider cannot run, if it cannot.
    pub blocked: Option<String>,
    pub models: Vec<Model>,
}

#[derive(Default)]
pub struct Catalog {
    pub providers: BTreeMap<String, Provider>,
    /// Cache files that exist but could not be understood.
    pub broken: BTreeSet<String>,
    /// T3 gave no usable provider at all.
    pub empty_t3: bool,
}

impl Catalog {
    pub fn unreadable(&self, provider: &str) -> bool {
        self.empty_t3 || self.broken.contains(provider)
    }

    pub fn model_ids(&self, provider: &str) -> Vec<&str> {
        let models = self
            .providers
            .get(provider)
            .map(|p| p.models.as_slice())
            .unwrap_or_default();
        models.iter().map(|m| m.id.as_str()).collect()
    }
}

fn read_json(file: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// Only these fields are read; the same files hold account details.
fn t3_provider(cache: &Value, hidden: &[&str]) -> Option<Provider> {
    let enabled = cache["enabled"].as_bool()?;
    let status = cache["status"].as_str()?;
    let mut models = Vec::new();
    for model in cache["models"].as_array()? {
        let id = model["slug"].as_str()?;
        if hidden.contains(&id) {
            continue;
        }
        let descriptors = model["capabilities"]["optionDescriptors"].as_array();
        let options = descriptors
            .into_iter()
            .flatten()
            .map(|option| {
                let injected = strings(&option["promptInjectedValues"]);
                let values = option["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v["id"].as_str())
                    .filter(|v| !injected.contains(v))
                    .map(String::from)
                    .collect();
                Choice {
                    id: text(option, "id").into(),
                    values: (option["type"] == "select").then_some(values),
                }
            })
            .collect();
        models.push(Model {
            id: id.into(),
            options,
        });
    }
    let blocked = if !enabled {
        Some("is disabled".into())
    } else if status != "ready" {
        Some(format!("is not ready (status \"{status}\")"))
    } else {
        None
    };
    Some(Provider {
        name: cache["displayName"].as_str().map(String::from),
        blocked,
        models,
    })
}

/// T3 has no public model list API, so this reads T3's internal cache and settings files.
pub fn from_t3(t3_home: &Path) -> Catalog {
    let settings = read_json(&t3_home.join("userdata").join("settings.json")).unwrap_or_default();
    let mut catalog = Catalog::default();
    for entry in std::fs::read_dir(t3_home.join("caches"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        // These hold sign-in data: never open them.
        if name.starts_with("acp-auth-")
            || name.starts_with("acp-model-options-")
            || name.ends_with("-probe.json")
        {
            continue;
        }
        if !entry.path().is_file() {
            continue;
        }
        let cache = read_json(&entry.path()).unwrap_or_default();
        if cache["instanceId"]
            .as_str()
            .is_some_and(|written| written != id)
        {
            continue;
        }
        let hidden = strings(&settings["providerModelPreferences"][id]["hiddenModels"]);
        match cache["instanceId"]
            .as_str()
            .and_then(|_| t3_provider(&cache, &hidden))
        {
            Some(provider) => {
                catalog.providers.insert(id.into(), provider);
            }
            None => {
                catalog.broken.insert(id.into());
            }
        }
    }
    catalog.empty_t3 = catalog.providers.is_empty();
    catalog
}

pub fn from_capabilities(file: &Path) -> Result<Catalog, String> {
    let caps = read_json(file)
        .ok_or_else(|| format!("cannot read capabilities file {} as JSON", file.display()))?;
    let mut catalog = Catalog::default();
    for p in caps["providers"].as_array().into_iter().flatten() {
        let models = p["models"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| Model {
                id: text(m, "id").into(),
                options: m["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|o| Choice {
                        id: text(o, "id").into(),
                        values: o["values"].as_array().map(|_| {
                            strings(&o["values"])
                                .into_iter()
                                .map(String::from)
                                .collect()
                        }),
                    })
                    .collect(),
            })
            .collect();
        let blocked = (p["canRunChildTask"] != true).then(|| "cannot run child tasks".into());
        let name = p["displayName"].as_str().map(String::from);
        catalog.providers.insert(
            text(p, "providerInstanceId").into(),
            Provider {
                name,
                blocked,
                models,
            },
        );
    }
    Ok(catalog)
}
