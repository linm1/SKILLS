//! `start`: starts a workflow run with the payload from a JSON file, so that no shell ever reads the task text.
//! On Windows `t3` is a .cmd file, and cmd.exe runs what follows an unquoted `&` or `|` as a command.

use crate::{next, print_json};
use serde_json::Value;
use std::fs;

/// The payload on one line, with every character that cmd.exe acts on written as its JSON code.
/// The only quotes left are those around keys and strings, so they always come in pairs.
fn payload(text: &str) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    let json = value.to_string();
    let mut safe = String::with_capacity(json.len());
    let mut chars = json.chars();
    let code = |c: char| format!("\\u{:04x}", u32::from(c));
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some(escaped @ ('"' | '\\')) => safe.push_str(&code(escaped)),
                Some(escaped) => safe.extend(['\\', escaped]),
                None => unreachable!("JSON never ends in a backslash"),
            },
            '&' | '|' | '<' | '>' | '^' | '%' | '!' => safe.push_str(&code(c)),
            _ => safe.push(c),
        }
    }
    Ok(safe)
}

/// A name that no shell and no program reads in another way.
fn plain(name: &str) -> bool {
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(c))
}

pub fn command(workflow: &str, key: &str, input_file: &str) -> i32 {
    if !plain(workflow) || !plain(key) {
        eprintln!("ERROR: a workflow name and a key may hold only letters, digits and - _ . : /");
        return 1;
    }
    let started = fs::read_to_string(input_file)
        .map_err(|e| format!("cannot read {input_file} as UTF-8 text: {e}"))
        .and_then(|text| payload(&text).map_err(|e| format!("{input_file} is not JSON: {e}")))
        .and_then(|input| next::t3(&["start", workflow, "--json", "--key", key], Some(&input)));
    match started {
        Ok(run) => {
            print_json(&run);
            0
        }
        Err(message) => {
            eprintln!("ERROR: {message}");
            1
        }
    }
}
