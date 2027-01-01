//! Text checks on the T3 workflow files. No JavaScript is run.

use serde_json::Value;

/// The source without comment lines and without block comments that start a line. Code after the
/// end of a block comment stays.
fn code(source: &str) -> String {
    let mut in_block = false;
    let mut out = String::new();
    for line in source.lines() {
        let mut rest = line;
        while in_block || rest.trim_start().starts_with("/*") {
            let end = rest.split_once("*/");
            in_block = end.is_none();
            rest = end.map_or("", |(_, after)| after);
            if in_block {
                break;
            }
        }
        if !rest.trim_start().starts_with("//") {
            out.push_str(rest);
        }
        out.push('\n');
    }
    out
}

/// `from "effect..."`, also when the name is on the next line.
fn imports_effect(code: &str) -> bool {
    code.match_indices("from").any(|(at, word)| {
        let line = code[..at].rfind('\n').map_or(0, |n| n + 1);
        let before = code[line..at].trim_start();
        let statement = before.is_empty()
            || ["import", "export", "}"]
                .iter()
                .any(|s| before.starts_with(s));
        let rest = code[at + word.len()..].trim_start();
        statement
            && ["\"effect\"", "\"effect/", "'effect'", "'effect/"]
                .iter()
                .any(|name| rest.starts_with(name))
    })
}

/// Constructs T3 cannot load.
pub fn forbidden(source: &str) -> Vec<&'static str> {
    let mut found = Vec::new();
    let code = code(source);
    if imports_effect(&code) {
        found.push("must not import from 'effect'");
    }
    for line in code.lines().map(str::trim_start) {
        let mut rest = line;
        for prefix in ["export ", "declare ", "const "] {
            rest = rest.strip_prefix(prefix).unwrap_or(rest);
        }
        let declares = |keyword: &str| {
            rest.strip_prefix(keyword)
                .is_some_and(|r| r.starts_with(|c: char| c.is_alphabetic() || c == '_'))
        };
        if declares("enum ") {
            found.push("contains non-erasable 'enum'");
        }
        if declares("namespace ") {
            found.push("contains non-erasable 'namespace'");
        }
    }
    found
}

fn leading_number(text: &str) -> Option<u64> {
    let digits: String = text
        .trim_start()
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

/// The number in `const NAME = <number>;`. A calculation is none: its first number is not its value.
pub fn constant(source: &str, name: &str) -> Option<u64> {
    let start = format!("const {name} =");
    let code = code(source);
    let rest = code
        .lines()
        .find_map(|line| line.trim_start().strip_prefix(&start));
    rest?.trim().strip_suffix(';')?.trim().parse().ok()
}

/// Every number written as `` `key`: <number> `` in a text for agents.
pub fn stated(text: &str, key: &str) -> Vec<u64> {
    let mark = format!("`{key}`:");
    text.match_indices(&mark)
        .filter_map(|(at, _)| leading_number(&text[at + mark.len()..]))
        .collect()
}

/// Versions registered for a workflow, and the version of the default export.
pub fn versions(source: &str, name: &str) -> (Vec<u64>, Option<u64>) {
    let code = code(source);
    let mut all = Vec::new();
    let mut default = None;
    let mut offset = 0;
    for line in code.split_inclusive('\n') {
        let rest = code[offset..].trim_start_matches([' ', '\t']);
        offset += line.len();
        let exported = rest.strip_prefix("export default ");
        let rest = exported.unwrap_or(rest);
        let version = if let Some(call) = rest.strip_prefix("workflow(") {
            call.trim_start()
                .strip_prefix(&format!("\"{name}\""))
                .and_then(|r| r.split_once("version:"))
                .and_then(|(_, r)| leading_number(r))
        } else if name == "plan-build-review" {
            rest.strip_prefix("definePlanBuildReview")
                .map(|r| r.trim_start_matches(|c: char| c.is_ascii_alphanumeric()))
                .and_then(|r| r.strip_prefix('('))
                .and_then(leading_number)
        } else {
            None
        };
        if let Some(version) = version {
            all.push(version);
            if exported.is_some() {
                default = Some(version);
            }
        }
    }
    (all, default)
}

/// Reads `const NAME ... = { ... }` as JSON: bare keys, comments and trailing commas allowed.
pub fn object_literal(source: &str, name: &str) -> Option<Value> {
    let after = &source[source.find(&format!("const {name}"))?..];
    let after = &after[after.find('=')?..];
    let mut chars = after[after.find('{')?..].chars().peekable();
    let mut json = String::new();
    let mut depth = 0;
    let mut comma = false;
    while let Some(c) = chars.next() {
        if c.is_whitespace() {
            continue;
        }
        if c == '/' && chars.peek() == Some(&'/') {
            chars.by_ref().find(|c| *c == '\n');
            continue;
        }
        if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut last = ' ';
            chars
                .by_ref()
                .find(|c| std::mem::replace(&mut last, *c) == '*' && *c == '/');
            continue;
        }
        if c == ',' {
            comma = true;
            continue;
        }
        if std::mem::take(&mut comma) && c != '}' && c != ']' {
            json.push(',');
        }
        match c {
            '"' | '\'' => {
                let mut value = String::new();
                loop {
                    match chars.next()? {
                        end if end == c => break,
                        '\\' => value.push(chars.next()?),
                        other => value.push(other),
                    }
                }
                json.push_str(&Value::String(value).to_string());
            }
            '{' | '[' => {
                depth += 1;
                json.push(c);
            }
            '}' | ']' => {
                depth -= 1;
                json.push(c);
                if depth == 0 {
                    return serde_json::from_str(&json).ok();
                }
            }
            ':' => json.push(c),
            _ => {
                let mut key = String::from(c);
                while let Some(next) = chars.next_if(|n| n.is_alphanumeric() || *n == '_') {
                    key.push(next);
                }
                json.push_str(&Value::String(key).to_string());
            }
        }
    }
    None
}
