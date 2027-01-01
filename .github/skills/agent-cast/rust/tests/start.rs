//! `start`, with a stand-in for `t3` that only writes down what it was given.
mod common;

use common::*;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

/// Writes its arguments to args.json and answers as T3 does. Node, as for T3 itself.
const PRINT: &str = r#"import fs from "node:fs";
fs.writeFileSync(new URL("args.json", import.meta.url), JSON.stringify(process.argv.slice(2)));
console.log('{"runId": "r1"}');
"#;

/// Every character that one of the shells acts on, and a command that would leave a file behind.
const NASTY: &str = "say \"hi\" & echo x>injected.txt | more < in > out ^ %PATH% %% !x! 'one' `two` $(three) $four\r\nC:\\dir\\ \\\" \\\\\tend: \u{6e2c}\u{8a66} é ü 🦀 ;,=() \\";

fn start(payload: &[u8], key: &str) -> (Sandbox, Out) {
    let sandbox = Sandbox::new();
    sandbox.write("t3/print.mjs", PRINT);
    // The same line as in T3's own t3.cmd.
    sandbox.write(
        "t3/t3.cmd",
        "@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\n>\"%~dp0line.txt\" echo %*\r\nnode \"%~dp0print.mjs\" %*\r\n",
    );
    fs::write(sandbox.path("input.json"), payload).unwrap();
    let t3 = if cfg!(windows) {
        "t3/t3.cmd"
    } else {
        "t3/print.mjs"
    };
    let out = output(
        sandbox
            .command(&sandbox.exe())
            .current_dir(sandbox.path(""))
            .env("T3CODE_CLI_PATH", sandbox.path(t3))
            .args([
                "start",
                "plan-build-review",
                "--key",
                key,
                "--input-file",
                "input.json",
            ]),
    );
    (sandbox, out)
}

fn given(sandbox: &Sandbox) -> Option<Vec<String>> {
    let text = fs::read_to_string(sandbox.path("t3/args.json")).ok()?;
    Some(serde_json::from_str(&text).unwrap())
}

#[test]
fn the_task_text_arrives_as_written_and_nothing_in_it_runs() {
    let payload = json!({"project": "C:\\code\\my app", "task": NASTY, NASTY: [1, true, null]});
    for text in [payload.to_string(), format!("\u{feff}{payload:#}")] {
        let (sandbox, out) = start(text.as_bytes(), "job-1");
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert_eq!(out.json()["runId"], "r1");
        let args = given(&sandbox).unwrap();
        assert_eq!(
            args[..7],
            [
                "workflow",
                "start",
                "plan-build-review",
                "--json",
                "--key",
                "job-1",
                "--input"
            ]
        );
        assert_eq!(args.len(), 8);
        let input = &args[7];
        let arrived: Value = serde_json::from_str(input).unwrap();
        assert_eq!(arrived, payload);
        assert!(
            !input.contains(['&', '|', '<', '>', '^', '%', '!', '\n']),
            "{input}"
        );
        assert!(!input.contains("\\\""), "{input}");
        assert!(!sandbox.path("injected.txt").exists());
        // Node reads a doubled quote as one quote. T3's own program does not: it ends the argument there.
        if cfg!(windows) {
            let line = fs::read(sandbox.path("t3/line.txt")).unwrap();
            assert!(!String::from_utf8_lossy(&line).contains("\"\""));
        }
    }
}

#[test]
fn a_key_that_a_shell_could_read_starts_nothing() {
    for key in ["a & b", "a\"b", "%PATH%", "a\\"] {
        let (sandbox, out) = start(b"{}", key);
        assert_eq!((out.code, given(&sandbox)), (1, None), "{key}");
    }
}

#[test]
fn a_bad_file_starts_nothing() {
    for payload in [&b"{\"task\": "[..], b"", b"\xff\xfe{\x00}\x00"] {
        let (sandbox, out) = start(payload, "k");
        assert_eq!(out.code, 1);
        assert!(out.stderr.contains("input.json"), "{}", out.stderr);
        assert_eq!(given(&sandbox), None);
    }
}

/// A payload is whole or refused, never cut: cmd.exe takes about 8,000 characters.
#[test]
fn a_long_payload_is_never_cut() {
    let plain = [7_000, 7_900, 8_100, 9_000, 40_000].map(|n| (n, "x".repeat(n)));
    // A backslash takes six characters.
    let coded = [1_200, 1_400].map(|n| (n * 6, "\\".repeat(n)));
    for (length, task) in plain.into_iter().chain(coded) {
        let payload = json!({"task": task});
        let (sandbox, out) = start(payload.to_string().as_bytes(), "k");
        match given(&sandbox) {
            Some(args) => assert_eq!(serde_json::from_str::<Value>(&args[7]).unwrap(), payload),
            None => assert_eq!(out.code, 1, "{length}"),
        }
        assert!(length > 7_200 || out.code == 0, "{}", out.stderr);
        assert!(out.stderr.len() < 1_000, "the error repeats the payload");
    }
}

fn texts(dir: &Path, found: &mut Vec<(String, String)>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if path.is_dir() {
            if !["rust", "bin", "upstream"].contains(&name.as_str()) {
                texts(&path, found);
            }
        } else if let Ok(text) = fs::read_to_string(&path) {
            found.push((name, text));
        }
    }
}

#[test]
fn no_text_of_the_skill_puts_a_payload_on_the_command_line() {
    let mut found = Vec::new();
    texts(&bundle(), &mut found);
    // The repository's own; the release package has none.
    if let Ok(readme) = fs::read_to_string(bundle().join("../../../README.md")) {
        found.push(("README.md".into(), readme));
    }
    for (name, text) in &found {
        let payload = text.replace("--input-file", "").contains("--input");
        assert!(
            !payload && !text.contains("t3 workflow start"),
            "{name}: give `agent-cast start ... --input-file`"
        );
    }
    for name in [
        "SKILL.md",
        "plan-build-review.ts",
        "cast-drift-watch.ts",
        "harness-audit.ts",
    ] {
        let (_, text) = found.iter().find(|(n, _)| n == name).unwrap();
        assert!(text.contains("agent-cast start "), "{name}");
    }
}
