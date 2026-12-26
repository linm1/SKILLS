//! roles.yaml: a strict subset of YAML. Anything outside it is an error, never a guess.

use crate::casting::Casting;
use std::collections::BTreeMap;

const FIELDS: [&str; 3] = ["provider", "model", "effort"];

pub struct Field {
    pub value: String,
    pub line: usize,
}

pub struct RoleLine {
    pub line: usize,
    pub fields: BTreeMap<&'static str, Field>,
}

#[derive(Default)]
pub struct RolesFile {
    /// Only roles that give at least one field.
    pub roles: BTreeMap<String, RoleLine>,
    pub errors: Vec<String>,
}

pub fn error(line: usize, role: Option<&str>, what: &str, valid: &str) -> String {
    let role = role.map(|r| format!("role \"{r}\": ")).unwrap_or_default();
    format!("roles.yaml line {line}: {role}{what}; valid: {valid}")
}

/// Splits at `separator` or at a comment `#`, but not inside a quoted value.
fn split_unquoted(text: &str, separator: Option<char>) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut start, mut quote, mut previous) = (0, None, ' ');
    for (at, c) in text.char_indices() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None if separator.is_none()
                && c == '#'
                && (at == 0 || previous == ' ' || previous == '\t') =>
            {
                return vec![&text[..at]];
            }
            None if Some(c) == separator => {
                parts.push(&text[start..at]);
                start = at + 1;
            }
            None if (c == '"' || c == '\'') && matches!(previous, ' ' | '{' | ',') => {
                quote = Some(c)
            }
            None => {}
        }
        previous = c;
    }
    parts.push(&text[start..]);
    parts
}

/// A scalar that any YAML reader takes the same way, or None.
fn scalar(raw: &str) -> Option<&str> {
    let raw = raw.trim();
    let first = raw.chars().next()?;
    if first == '"' || first == '\'' {
        let inner = raw.strip_prefix(first)?.strip_suffix(first)?;
        let escaped = first == '"' && inner.contains('\\');
        let plain = !inner.contains(first) && !escaped;
        return (plain && !inner.is_empty()).then_some(inner);
    }
    let bad = "-?:,[]{}#&*!|>%@`".contains(first)
        || raw.contains(['[', ']', '{', '}', ','])
        || raw.contains(": ")
        || raw.ends_with(':');
    (!bad).then_some(raw)
}

/// `key:` then nothing or a space, then the rest.
fn key_value(text: &str) -> Option<(&str, &str)> {
    let (key, rest) = text.split_once(':')?;
    let named = !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    (named && (rest.is_empty() || rest.starts_with(' '))).then(|| (key, rest.trim()))
}

struct Parser {
    /// The roles that exist; None accepts any name.
    names: Option<Vec<String>>,
    example: String,
    file: RolesFile,
}

impl Parser {
    fn broken(&mut self, line: usize, what: &str) {
        let message = error(line, None, what, &self.example);
        self.file.errors.push(message);
    }

    fn field(
        &mut self,
        role: &str,
        fields: &mut BTreeMap<&'static str, Field>,
        line: usize,
        text: &str,
    ) {
        let Some((key, raw)) = key_value(text.trim()) else {
            return self.broken(
                line,
                "expected \"field: value\" with a space after the colon",
            );
        };
        let mut fail = |what: String, valid: &str| {
            self.file.errors.push(error(line, Some(role), &what, valid))
        };
        let Some(key) = FIELDS.into_iter().find(|f| *f == key) else {
            return fail(format!("unknown field \"{key}\""), &FIELDS.join(", "));
        };
        if fields.contains_key(key) {
            return fail(
                format!("field \"{key}\" is written twice"),
                "each field once",
            );
        }
        match scalar(raw) {
            Some(value) => {
                fields.insert(
                    key,
                    Field {
                        value: value.into(),
                        line,
                    },
                );
            }
            None => fail(format!("cannot read the value of \"{key}\""), &self.example),
        }
    }

    /// Reads a top-level line; returns the role whose indented lines may follow.
    fn role(
        &mut self,
        number: usize,
        text: &str,
        seen: &mut Vec<String>,
    ) -> Option<(String, RoleLine, bool)> {
        let Some((name, rest)) = key_value(text) else {
            self.broken(number, "expected \"role:\" followed by a space and { ... }");
            return None;
        };
        if let Some(names) = &self.names {
            if !names.iter().any(|n| n == name) {
                let valid = names.join(", ");
                self.file
                    .errors
                    .push(error(number, Some(name), "unknown role", &valid));
                return None;
            }
        }
        if seen.iter().any(|s| s == name) {
            self.file.errors.push(error(
                number,
                Some(name),
                "role is written twice",
                "each role once",
            ));
            return None;
        }
        seen.push(name.into());
        let mut role = RoleLine {
            line: number,
            fields: BTreeMap::new(),
        };
        if rest.is_empty() {
            return Some((name.into(), role, true));
        }
        let Some(inner) = rest.strip_prefix('{').and_then(|r| r.strip_suffix('}')) else {
            self.broken(number, "expected { ... } closed on the same line");
            return None;
        };
        if !inner.trim().is_empty() {
            for part in split_unquoted(inner, Some(',')) {
                self.field(name, &mut role.fields, number, part);
            }
        }
        Some((name.into(), role, false))
    }

    fn keep(&mut self, open: Option<(String, RoleLine, bool)>) {
        if let Some((name, role, _)) = open {
            if !role.fields.is_empty() {
                self.file.roles.insert(name, role);
            }
        }
    }
}

/// The user's roles.yaml.
pub fn parse(text: &str, casting: &Casting) -> RolesFile {
    let names = casting.role_names().into_iter().map(String::from).collect();
    read(text, Some(names), casting.example_line())
}

/// The skill's roles.example.yaml, which defines the roles.
pub fn parse_defaults(text: &str) -> RolesFile {
    let example = "role: { provider: name, model: name, effort: value }";
    read(text, None, example.into())
}

fn read(text: &str, names: Option<Vec<String>>, example: String) -> RolesFile {
    let mut parser = Parser {
        names,
        example,
        file: RolesFile::default(),
    };
    let mut seen = Vec::new();
    // The role being read: name, content, and whether indented lines belong to it.
    let mut open: Option<(String, RoleLine, bool)> = None;
    let mut indent_of_block = None;
    // Set after a broken role line, so its indented lines add no further errors.
    let mut skipping = false;
    let mut started = false;
    for (index, raw) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let number = index + 1;
        let line = split_unquoted(raw, None)[0].trim_end_matches([' ', '\t']);
        if line.is_empty() {
            continue;
        }
        if !std::mem::replace(&mut started, true) && line == "---" {
            continue;
        }
        let body = line.trim_start_matches(' ');
        let indent = line.len() - body.len();
        if line.contains(|c: char| c.is_whitespace() && c != ' ') {
            parser.broken(
                number,
                "tabs and special spaces are not allowed, use plain spaces",
            );
        } else if indent > 0 {
            match &mut open {
                Some((name, role, true)) => {
                    if *indent_of_block.get_or_insert(indent) != indent {
                        parser.broken(number, "indentation differs from the line above");
                    } else {
                        parser.field(name, &mut role.fields, number, body);
                    }
                }
                _ if skipping => {}
                _ => parser.broken(number, "indented line without a \"role:\" line above it"),
            }
        } else {
            parser.keep(open.take());
            open = parser.role(number, body, &mut seen);
            skipping = open.is_none();
            indent_of_block = None;
        }
    }
    parser.keep(open);
    parser.file
}
