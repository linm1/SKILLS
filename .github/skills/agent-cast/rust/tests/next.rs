//! `next`: one test per row of the decision table, with a stand-in for `t3` and the run records that
//! workflows/test/next-records.test.mjs makes from real runs of the workflow.
mod common;

use common::*;
use serde_json::{json, Value};
use std::fs;

const FULL: &str = "full-access/default";
const AUTO: &str = "auto/default";

/// Logs its arguments and answers `workflow list` and `workflow show <id>` from files next to it.
#[cfg(windows)]
const FAKE: (&str, &str) = (
    "t3.cmd",
    "@echo off\r\n>>\"%~dp0calls.log\" echo %*\r\nif \"%~2\"==\"show\" goto show\r\nif not \"%~2\"==\"list\" exit /b 9\r\nif \"%~6\"==\"--before\" goto older\r\ntype \"%~dp0list.json\"\r\nexit /b\r\n:older\r\ntype \"%~dp0older.json\"\r\nexit /b\r\n:show\r\ntype \"%~dp0show-%~3.json\"\r\nexit /b\r\n",
);
#[cfg(not(windows))]
const FAKE: (&str, &str) = (
    "t3.sh",
    "d=$(dirname \"$0\")\necho \"$*\" >>\"$d/calls.log\"\ncase \"$2\" in\nshow) cat \"$d/show-$3.json\" ;;\nlist) if [ \"$6\" = --before ]; then cat \"$d/older.json\"; else cat \"$d/list.json\"; fi ;;\n*) exit 9 ;;\nesac\n",
);

fn fixture(name: &str) -> Vec<Value> {
    let file = bundle().join(format!("rust/tests/fixtures/next/{name}.json"));
    serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap()
}

/// T3 with these runs. The parent is first; the list is newest first, as T3's is.
fn t3(records: &[Value]) -> Sandbox {
    let sandbox = Sandbox::new();
    sandbox.write(&format!("t3/{}", FAKE.0), FAKE.1);
    for record in records {
        let id = text(&record["run"]["runId"]);
        sandbox.write(&format!("t3/show-{id}.json"), &record.to_string());
    }
    let rows: Vec<&Value> = records.iter().rev().map(|r| &r["run"]).collect();
    sandbox.write("t3/list.json", &json!(rows).to_string());
    sandbox
}

fn calls(sandbox: &Sandbox) -> Vec<String> {
    let log = fs::read_to_string(sandbox.path("t3/calls.log")).unwrap_or_default();
    log.lines().map(|l| l.trim().to_string()).collect()
}

/// Runs `next`, and checks that it only ever reads.
fn next(sandbox: &Sandbox, args: &[&str]) -> Out {
    let out = output(
        sandbox
            .command(&sandbox.exe())
            .env("T3CODE_CLI_PATH", sandbox.path(&format!("t3/{}", FAKE.0)))
            .arg("next")
            .args(args),
    );
    for call in calls(sandbox) {
        assert!(
            call.starts_with("workflow show ") || call.starts_with("workflow list "),
            "next called t3 with: {call}"
        );
    }
    out
}

fn decided(sandbox: &Sandbox, args: &[&str]) -> (String, Value) {
    let out = next(sandbox, args);
    assert_eq!(out.code, 0, "{}{}", out.stdout, out.stderr);
    let json = out.json();
    (text(&json["action"]).to_string(), json)
}

fn about(records: &[Value], access: &str) -> (String, Value) {
    decided(&t3(records), &["--access", access, "--run", "run"])
}

fn action(records: &[Value]) -> String {
    about(records, FULL).0
}

fn set(mut records: Vec<Value>, run: usize, key: &str, value: Value) -> Vec<Value> {
    records[run]["run"][key] = value;
    records
}

// ── Before there is a run ──

#[test]
fn a_thread_that_may_not_start_the_workflow_uses_the_skill() {
    let sandbox = t3(&[]);
    for access in [
        "auto/plan",
        "auto-accept-edits/default",
        "full-access/plan",
        "approval-required/default",
    ] {
        let (action, json) = decided(&sandbox, &["--access", access]);
        assert_eq!(action, "use_skill");
        assert!(text(&json["reason"]).contains(access), "{json}");
        let (action, _) = decided(&sandbox, &["--access", access, "--start-error", "refused"]);
        assert_eq!(action, "use_skill");
    }
    assert_eq!(calls(&sandbox), Vec::<String>::new());
}

#[test]
fn no_run_and_no_error_starts() {
    let (action, json) = decided(&t3(&[]), &["--access", FULL, "--wait"]);
    assert_eq!(action, "start");
    assert_eq!(
        (&json["cancel"], &json["threads"]),
        (&json!([]), &json!([]))
    );
}

#[test]
fn an_auto_thread_starts_the_workflow_and_looks_for_a_lost_start() {
    assert_eq!(decided(&t3(&[]), &["--access", AUTO]).0, "start");
    let args = ["--access", AUTO, "--start-error", "no reply"];
    let sandbox = t3(&fixture("crash-in-part"));
    unreadable_with(&sandbox, &args, "run (waiting: a task)");
    let (action, _) = decided(&sandbox, &[&args[..], &["--others", "run"]].concat());
    assert_eq!(action, "use_skill");
}

#[test]
fn an_auto_thread_follows_a_run_but_leaves_its_question_to_the_user() {
    assert_eq!(about(&fixture("crash-in-part"), AUTO).0, "wait");
    assert_eq!(about(&fixture("not-approved"), AUTO).0, "report");
    let only_the_user = "Only the user answers it, not you";
    for (access, said) in [(AUTO, true), (FULL, false)] {
        let (action, json) = about(&fixture("blocked-asking"), access);
        assert_eq!(action, "ask_user");
        assert_eq!(text(&json["reason"]).contains(only_the_user), said);
    }
}

#[test]
fn a_refused_start_uses_the_skill() {
    let (action, json) = decided(
        &t3(&[]),
        &["--access", FULL, "--start-error", "workflows are off"],
    );
    assert_eq!(action, "use_skill");
    assert!(
        text(&json["reason"]).contains("workflows are off"),
        "{json}"
    );
}

#[test]
fn a_failed_start_with_a_run_nobody_looked_at_does_not_fall_back() {
    let sandbox = t3(&fixture("crash-in-part"));
    let args = ["--access", FULL, "--start-error", "no reply"];
    unreadable_with(&sandbox, &args, "run (waiting: a task)");
    let (action, _) = decided(&sandbox, &[&args[..], &["--others", "run"]].concat());
    assert_eq!(action, "use_skill");
    // The run can have ended before anyone looked: its result is not built again either.
    let ended = t3(&fixture("blocked"));
    unreadable_with(&ended, &args, "run (stopped: a task)");
    let (action, _) = decided(&ended, &[&args[..], &["--others", "run"]].concat());
    assert_eq!(action, "use_skill");
    // Only the newest of the ended ones: the older are from before the start.
    let mut older = fixture("blocked");
    older.push(older[0].clone());
    older[0]["run"]["runId"] = json!("old");
    let (action, _) = decided(&t3(&older), &[&args[..], &["--others", "run"]].concat());
    assert_eq!(action, "use_skill");
}

#[test]
fn a_failed_start_without_a_readable_list_is_unknown_and_a_missing_t3_is_not() {
    let args = ["--access", FULL, "--start-error", "no reply"];
    let sandbox = t3(&[]);
    fs::remove_file(sandbox.path("t3/list.json")).unwrap();
    unreadable_with(&sandbox, &args, "no reply");
    let gone = output(
        sandbox
            .command(&sandbox.exe())
            .env("T3CODE_CLI_PATH", sandbox.path("t3/none.exe"))
            .arg("next")
            .args(args),
    );
    assert_eq!(gone.json()["action"], "use_skill", "{}", gone.stderr);
}

#[test]
fn a_lost_reply_that_turns_out_to_have_started_follows_the_run() {
    let sandbox = t3(&fixture("crash-in-part"));
    let args = [
        "--access",
        FULL,
        "--start-error",
        "no reply",
        "--run",
        "run",
    ];
    assert_eq!(decided(&sandbox, &args).0, "wait");
}

// ── A run that ended ──

#[test]
fn completed_and_skipped_runs_are_reported() {
    let records = fixture("not-approved");
    assert_eq!(records[0]["run"]["result"]["status"], "not_approved");
    assert_eq!(action(&records), "report");
    assert_eq!(
        action(&set(records, 0, "status", json!("skipped"))),
        "report"
    );
}

#[test]
fn a_technical_stop_uses_the_skill() {
    assert_eq!(action(&fixture("technical-stop")), "use_skill");
}

#[test]
fn any_other_stop_is_a_result() {
    assert_eq!(action(&fixture("blocked")), "report");
}

#[test]
fn our_own_cancel_uses_the_skill_and_a_persons_cancel_is_reported() {
    let cancelled = set(fixture("crash-in-part"), 0, "status", json!("cancelled"));
    let ours = set(
        cancelled.clone(),
        0,
        "detail",
        json!("agent-cast fallback: a part hangs"),
    );
    assert_eq!(action(&ours), "use_skill");
    let theirs = set(cancelled, 0, "detail", json!("not today"));
    assert_eq!(action(&theirs), "report");
}

// ── An open run ──

#[test]
fn a_parent_waiting_on_a_child_that_t3_will_resume_waits() {
    let records = fixture("crash-in-part");
    assert_eq!(records[0]["run"]["status"], "waiting");
    assert_eq!(action(&records), "wait");
}

#[test]
fn a_run_that_cannot_wake_by_itself_is_cancelled_first() {
    let crashed = fixture("crash-in-part");
    let given_up = set(crashed.clone(), 2, "resumesAt", Value::Null);
    let retired = set(crashed.clone(), 2, "retired", json!(true));
    for records in [&given_up, &retired] {
        let (action, json) = about(records, FULL);
        assert_eq!(action, "cancel_then_skill");
        assert_eq!(json["cancel"], json!(["run"]), "the parent, not the part");
        // Also when the access was narrowed after the start.
        for access in ["auto/plan", "approval-required/default"] {
            assert_eq!(about(records, access).0, "ask_user");
        }
        let (action, json) = about(records, AUTO);
        assert_eq!(action, "ask_user");
        let command = "t3 workflow cancel run --reason \"agent-cast fallback: <why>\"";
        let reason = text(&json["reason"]);
        assert!(reason.contains(command), "{json}");
        let only_stop = "t3 workflow cancel run --reason \"stopped by the user\"";
        assert!(reason.ends_with(only_stop), "{json}");
        assert_eq!(json["cancel"], json!([]));
    }
    // A part that ended says nothing about the run.
    assert_eq!(action(&set(crashed, 1, "retired", json!(true))), "wait");
}

#[test]
fn an_open_question_goes_to_the_user() {
    assert_eq!(action(&fixture("blocked-asking")), "ask_user");
    let mut records = fixture("crash-in-part");
    records[2]["run"]["status"] = json!("waiting");
    records[2]["steps"] =
        json!([{"name": "build-blocked-1", "kind": "ask", "endedAt": null, "threadId": null}]);
    assert_eq!(action(&records), "ask_user");
    // It is not held back until T3 resumes another part.
    let mut records = fixture("crash-in-part");
    records[0]["steps"].as_array_mut().unwrap().push(
        json!({"name": "build-join-2-blocked", "kind": "ask", "endedAt": null, "threadId": null}),
    );
    assert_eq!(action(&records), "ask_user");
}

#[test]
fn a_run_at_work_waits() {
    let mut records = set(fixture("blocked-asking"), 0, "status", json!("running"));
    records[0]["steps"].as_array_mut().unwrap().pop();
    assert_eq!(action(&records), "wait");
}

#[test]
fn wait_returns_at_once_when_there_is_nothing_to_wait_for() {
    let sandbox = t3(&fixture("not-approved"));
    let (action, _) = decided(&sandbox, &["--access", FULL, "--run", "run", "--wait"]);
    assert_eq!(action, "report");
}

// ── What cannot be read is not a failure ──

fn unreadable(sandbox: &Sandbox, needle: &str) {
    unreadable_with(sandbox, &["--access", FULL, "--run", "run"], needle);
}

fn unreadable_with(sandbox: &Sandbox, args: &[&str], needle: &str) {
    let out = next(sandbox, args);
    assert_eq!(out.code, 1, "{needle}: {}{}", out.stdout, out.stderr);
    assert_eq!(out.stdout, "", "{needle}: no action at all");
    assert!(out.stderr.contains(needle), "{needle:?}: {}", out.stderr);
}

#[test]
fn an_unreadable_run_is_an_error_without_an_action() {
    unreadable(&t3(&[]), "workflow show run");
    let records = fixture("crash-in-part");
    let garbled = t3(&records);
    garbled.write("t3/show-run.json", "Starting the server...");
    unreadable(&garbled, "not JSON");
    let no_part = t3(&records);
    fs::remove_file(no_part.path("t3/show-run-part-2.json")).unwrap();
    unreadable(&no_part, "workflow show run-part-2");
    let no_list = t3(&records);
    fs::remove_file(no_list.path("t3/list.json")).unwrap();
    unreadable(&no_list, "workflow list");
    let not_listed = t3(&records);
    not_listed.write("t3/list.json", "[]");
    unreadable(&not_listed, "does not have run run");
    let gone = t3(&records);
    fs::remove_file(gone.path(&format!("t3/{}", FAKE.0))).unwrap();
    unreadable(&gone, "t3");
}

#[test]
fn an_unknown_state_or_another_workflow_is_an_error() {
    let records = fixture("crash-in-part");
    for (run, key, value, needle) in [
        (0, "status", json!("sleeping"), "sleeping"),
        (2, "status", json!("sleeping"), "sleeping"),
        (0, "workflow", json!("harness-audit"), "harness-audit"),
        (0, "resumesAt", json!(5), "resumesAt"),
    ] {
        unreadable(&t3(&set(records.clone(), run, key, value)), needle);
    }
    let mut missing = records.clone();
    missing[2]["run"]
        .as_object_mut()
        .unwrap()
        .remove("resumesAt");
    unreadable(&t3(&missing), "resumesAt");
}

#[test]
fn a_run_without_tags_is_read_and_other_missing_fields_are_errors() {
    // T3 leaves `tags` out while a run has none; the fixtures always have it.
    let records = fixture("crash-in-part");
    let mut without = records.clone();
    for record in &mut without {
        record["run"].as_object_mut().unwrap().remove("tags");
    }
    assert_eq!(about(&without, FULL), about(&records, FULL));
    for wrong in [Value::Null, json!("technical-stop"), json!({})] {
        unreadable(
            &t3(&set(records.clone(), 0, "tags", wrong)),
            "no list of tags",
        );
    }
    for key in ["status", "detail", "retired"] {
        let mut missing = records.clone();
        missing[0]["run"].as_object_mut().unwrap().remove(key);
        unreadable(&t3(&missing), key);
    }
}

// ── Continuing from the work ──

#[test]
fn threads_name_the_builder_of_a_part_that_was_built() {
    let (_, json) = about(&fixture("crash-in-part"), FULL);
    let threads = json["threads"].as_array().unwrap();
    for part in ["1", "2"] {
        let builder = json!({"runId": format!("run-part-{part}"), "step": "build-start", "threadId": format!("thread-part-{part}:build-start")});
        assert!(threads.contains(&builder), "{json}");
    }
    assert!(threads.iter().any(|t| t["runId"] == "run"), "{json}");
    // A thread that several steps used is named once, at its first step.
    let ids: Vec<&str> = threads.iter().map(|t| text(&t["threadId"])).collect();
    let unique: std::collections::BTreeSet<&str> = ids.iter().copied().collect();
    assert_eq!(ids.len(), unique.len(), "{json}");
}

#[test]
fn a_builder_that_the_parent_used_again_is_still_named_at_its_part() {
    let mut records = fixture("crash-in-part");
    records[0]["steps"].as_array_mut().unwrap().push(
        json!({"name": "build-join-2", "kind": "agent", "endedAt": null, "threadId": "thread-part-1:build-start"}),
    );
    let (_, json) = about(&records, FULL);
    let named: Vec<&Value> = json["threads"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["threadId"] == "thread-part-1:build-start")
        .collect();
    assert_eq!(named.len(), 1, "{json}");
    assert_eq!(named[0]["step"], "build-start");
    assert_eq!(named[0]["runId"], "run-part-1");
}

#[test]
fn what_the_user_was_told_is_not_told_again_but_something_new_is() {
    let mut records = fixture("blocked-asking");
    let (_, json) = about(&records, FULL);
    let first = text(&json["question"]).to_string();
    let with = |records: &[Value], asked: &str, access: &str| {
        let args = ["--access", access, "--run", "run", "--asked", asked];
        decided(&t3(records), &args)
    };
    assert_eq!(with(&records, &first, FULL).0, "wait");
    records[0]["steps"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name": "another", "kind": "ask", "endedAt": null, "threadId": null}));
    let (action, json) = with(&records, &first, FULL);
    assert_eq!(
        (action.as_str(), &json["question"]),
        ("ask_user", &json!("run/another"))
    );
    assert_eq!(
        with(&records, &format!("{first},run/another"), FULL).0,
        "wait"
    );

    let stuck = set(fixture("crash-in-part"), 2, "resumesAt", Value::Null);
    let (_, json) = about(&stuck, AUTO);
    assert_eq!(json["question"], "run-part-2/paused");
    assert_eq!(with(&stuck, "run-part-2/paused", AUTO).0, "wait");
    assert_eq!(
        with(&stuck, "run-part-2/paused", FULL).0,
        "cancel_then_skill"
    );
}

#[test]
fn parts_of_an_older_run_are_found_on_a_later_page() {
    let records = set(fixture("crash-in-part"), 2, "resumesAt", Value::Null);
    let sandbox = t3(&records);
    let newer: Vec<Value> = (0..500)
        .map(|n| json!({"runId": format!("other-{n}"), "parentRunId": null}))
        .collect();
    sandbox.write("t3/list.json", &json!(newer).to_string());
    let rows: Vec<&Value> = records.iter().rev().map(|r| &r["run"]).collect();
    sandbox.write("t3/older.json", &json!(rows).to_string());
    let (action, _) = decided(&sandbox, &["--access", FULL, "--run", "run"]);
    assert_eq!(action, "cancel_then_skill");
    assert!(calls(&sandbox).iter().any(|c| c.ends_with("other-499")));
}

#[test]
fn a_wrong_command_line_is_refused() {
    let sandbox = t3(&[]);
    for args in [
        &[][..],
        &["--access", "full-access"],
        &["--access", "/default"],
        &["--access", FULL, "--start"],
    ] {
        assert_eq!(next(&sandbox, args).code, 2, "{args:?}");
    }
}
