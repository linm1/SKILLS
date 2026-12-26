//! casting.json is the only place that knows anything about particular providers, and
//! roles.example.yaml the only one that names default models.

use crate::roles_file;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::path::Path;

pub struct Casting(pub Value);

pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

pub fn strings(value: &Value) -> Vec<&str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

pub fn entries(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value.as_object().into_iter().flatten()
}

impl Casting {
    pub fn load(root: &Path) -> Result<Self, String> {
        let file = root.join("casting.json");
        let fail = |e: String| format!("cannot read {}: {e}", file.display());
        let text = std::fs::read_to_string(&file).map_err(|e| fail(e.to_string()))?;
        let value: Map<String, Value> = serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|e| fail(e.to_string()))?;
        let mut casting = Casting(Value::Object(value));
        casting.0["roles"] = casting.default_roles(&root.join("roles.example.yaml"))?;
        Ok(casting)
    }

    /// The skill's own cast, used for every role or field the user's roles.yaml leaves out.
    fn default_roles(&self, file: &Path) -> Result<Value, String> {
        let fail = |e: String| format!("cannot read {}: {e}", file.display());
        let text = std::fs::read_to_string(file).map_err(|e| fail(e.to_string()))?;
        let parsed = roles_file::parse_defaults(&text);
        if !parsed.errors.is_empty() {
            return Err(fail(parsed.errors.join("; ")));
        }
        let mut roles = Map::new();
        for (name, line) in parsed.roles {
            let field = |key: &str| line.fields.get(key).map(|f| f.value.as_str());
            let missing = |key: &str| fail(format!("role \"{name}\" has no usable {key}"));
            let provider = field("provider")
                .and_then(|written| self.subscription(written))
                .ok_or_else(|| missing("provider"))?;
            let family = field("model").ok_or_else(|| missing("model"))?;
            let mut role = json!({"providerInstanceId": provider, "family": family});
            if let Some(effort) = field("effort").filter(|e| !e.eq_ignore_ascii_case("default")) {
                let option = self
                    .effort_option(provider)
                    .ok_or_else(|| missing("effort"))?;
                role["options"] = json!({ option: effort });
            }
            roles.insert(name, role);
        }
        Ok(Value::Object(roles))
    }

    /// The provider id for an id or alias in casting.json.
    fn subscription(&self, written: &str) -> Option<&str> {
        let same = |other: &str| other.eq_ignore_ascii_case(written);
        self.subscription_ids()
            .into_iter()
            .find(|id| same(id) || self.aliases(id).into_iter().any(same))
    }

    pub fn role_names(&self) -> Vec<&str> {
        entries(&self.0["roles"])
            .map(|(name, _)| name.as_str())
            .collect()
    }

    pub fn role(&self, name: &str) -> &Value {
        &self.0["roles"][name]
    }

    pub fn subscription_ids(&self) -> Vec<&str> {
        entries(&self.0["subscriptions"])
            .map(|(id, _)| id.as_str())
            .collect()
    }

    pub fn aliases(&self, provider: &str) -> Vec<&str> {
        strings(&self.0["subscriptions"][provider]["aliases"])
    }

    pub fn effort_option(&self, provider: &str) -> Option<&str> {
        self.0["subscriptions"][provider]["effortOption"].as_str()
    }

    pub fn hinted(&self, option: &str) -> bool {
        let option = option.to_lowercase();
        strings(&self.0["effortOptionHints"])
            .iter()
            .any(|hint| option.contains(&hint.to_lowercase()))
    }

    /// The role's own effort: its option id and value.
    pub fn default_effort<'a>(&'a self, role: &'a Value) -> Option<(&'a str, &'a str)> {
        let configured = self.effort_option(text(role, "providerInstanceId"));
        let option = entries(&role["options"])
            .find(|(id, _)| Some(id.as_str()) == configured)
            .or_else(|| entries(&role["options"]).find(|(id, _)| self.hinted(id)))?;
        Some((option.0.as_str(), option.1.as_str()?))
    }

    /// Every skill any scene routes to.
    pub fn skills(&self) -> BTreeSet<String> {
        entries(&self.0["scenes"])
            .flat_map(|(_, scene)| [&scene["skillsCore"], &scene["skillsConditional"]])
            .flat_map(strings)
            .map(String::from)
            .collect()
    }

    /// One correct roles.yaml line, built from the default cast so the exe holds no model words.
    pub fn example_line(&self) -> String {
        let names = self.role_names();
        let name = if names.contains(&"reviewer") {
            "reviewer"
        } else {
            names.first().copied().unwrap_or("lead")
        };
        let role = self.role(name);
        let provider = text(role, "providerInstanceId");
        let provider = self.aliases(provider).first().copied().unwrap_or(provider);
        let effort = self
            .default_effort(role)
            .map(|(_, value)| format!(", effort: {value}"))
            .unwrap_or_default();
        format!(
            "{name}: {{ provider: {provider}, model: {}{effort} }}",
            text(role, "family")
        )
    }
}
