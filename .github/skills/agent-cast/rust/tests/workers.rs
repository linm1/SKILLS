//! `count`, `worker_2` and `worker_3` in roles.yaml, and the `workers` list of `resolve`.
mod common;

use common::*;
use serde_json::{json, Value};

fn boxed() -> Sandbox {
    let sandbox = Sandbox::new();
    sandbox.standard_caches();
    sandbox
}

/// `resolve` on this roles.yaml; it must succeed.
fn ok(sandbox: &Sandbox, yaml: &str) -> Value {
    let (out, r) = sandbox.roles(yaml);
    assert_eq!(out.code, 0, "{yaml}: {}", out.stderr);
    r
}

fn workers(r: &Value) -> &Vec<Value> {
    r["workers"].as_array().expect("workers is a list")
}

fn target(provider: &str, model: &str, option: &str, effort: &str) -> Value {
    json!({"providerInstanceId": provider, "model": model, "options": {option: effort}})
}

fn sonnet(effort: &str) -> Value {
    target("claudeAgent", "claude-sonnet-5-6", "effort", effort)
}

fn sol(effort: &str) -> Value {
    target("codex", "gpt-6.2-sol", "reasoningEffort", effort)
}

#[test]
fn without_count_or_extra_lines_there_are_two_copies_of_the_work_target() {
    let sandbox = boxed();
    for yaml in ["", "worker: { effort: low }", "reviewer: { effort: low }"] {
        let r = ok(&sandbox, yaml);
        assert_eq!(workers(&r), &vec![r["scenes"]["work"].clone(); 2], "{yaml}");
        assert!(r["roles"].get("worker_2").is_none());
    }
}

#[test]
fn nothing_to_dispatch_means_no_workers() {
    let (out, r) = boxed().roles("builder: { effort: low }");
    assert_eq!(out.code, 1);
    assert_eq!(r["workers"], json!([]));
}

#[test]
fn count_sets_the_number_of_workers() {
    let sandbox = boxed();
    for count in 1..=3 {
        for yaml in [
            format!("worker: {{ count: {count} }}"),
            format!("worker:\n  count: {count}"),
        ] {
            let r = ok(&sandbox, &yaml);
            assert_eq!(
                workers(&r),
                &vec![r["scenes"]["work"].clone(); count],
                "{yaml}"
            );
        }
    }
}

#[test]
fn a_line_with_only_a_count_changes_nothing_but_the_number() {
    let sandbox = boxed();
    // With the lead on the worker's subscription, a customised worker would be named in a warning.
    sandbox.set_default("worker", "provider: openai, model: gpt-sol, effort: high");
    let (_, without) = sandbox.roles("lead: { effort: low }");
    let (_, counted) = sandbox.roles("lead: { effort: low }\nworker: { count: 1 }");
    for key in ["ok", "roles", "scenes", "warnings", "errors"] {
        assert_eq!(counted[key], without[key], "{key}");
    }
    assert!(joined(&counted["warnings"]).contains("skill default"));
    assert_eq!(workers(&counted).len(), 1);
}

#[test]
fn a_wrong_count_names_its_line_and_the_choices() {
    let sandbox = boxed();
    for bad in ["0", "4", "two", "1.5", "+2", "02", "-1", "[2]", ""] {
        let (out, r) = sandbox.roles(&format!("\nworker: {{ count: {bad} }}"));
        assert_eq!(out.code, 1, "{bad}");
        assert_eq!(r["workers"], json!([]), "{bad}");
        assert_eq!(r["scenes"], json!({}), "{bad}");
        let errors = joined(&r["errors"]);
        assert!(
            errors.starts_with("roles.yaml line 2: role \"worker\": ")
                && errors.ends_with("; valid: 1, 2, 3"),
            "{bad}: {errors}"
        );
    }
}

#[test]
fn count_is_a_field_of_the_worker_line_only() {
    let sandbox = boxed();
    for role in ["reviewer", "worker_2"] {
        let (_, r) = sandbox.roles(&format!("{role}: {{ count: 2 }}"));
        assert_eq!(
            r["errors"],
            json!([format!(
                "roles.yaml line 1: role \"{role}\": unknown field \"count\"; valid: provider, model, effort"
            )])
        );
    }
    let (_, r) = sandbox.roles("worker: { speed: fast }");
    assert!(joined(&r["errors"]).ends_with("valid: provider, model, effort, count"));
    let (_, r) = sandbox.roles("worker: { count: 2, count: 2 }");
    assert!(joined(&r["errors"]).contains("field \"count\" is written twice"));
}

#[test]
fn worker_2_takes_what_it_leaves_out_from_the_worker_line() {
    let sandbox = boxed();
    let worker = "worker: { provider: openai, model: gpt-sol, effort: low }\n";
    for (line, second) in [
        // Everything but the effort.
        ("worker_2: { effort: max }", sol("max")),
        // Everything but the model.
        (
            "worker_2: { model: gpt-astra }",
            target("codex", "gpt-6.3-astra", "reasoningEffort", "low"),
        ),
        // Only the effort.
        (
            "worker_2: { provider: anthropic, model: claude-sonnet }",
            sonnet("low"),
        ),
    ] {
        let r = ok(&sandbox, &format!("{worker}{line}"));
        assert_eq!(workers(&r), &vec![sol("low"), second], "{line}");
    }
    // A worker line without the field leaves the skill's default.
    let r = ok(&sandbox, "worker_2: { effort: low }");
    assert_eq!(workers(&r), &vec![sonnet("high"), sonnet("low")]);
}

#[test]
fn an_effort_taken_from_the_worker_line_that_the_model_lacks_is_only_a_warning() {
    let sandbox = boxed();
    let r = ok(
        &sandbox,
        "worker: { effort: max }\nworker_2: { provider: google, model: gemini-neon }",
    );
    assert_eq!(
        workers(&r)[1],
        json!({"providerInstanceId": "antigravity", "model": "gemini-4-neon"})
    );
    let warnings = joined(&r["warnings"]);
    assert!(
        warnings.contains("roles.yaml line 2: role \"worker_2\": gemini-4-neon does not offer"),
        "{warnings}"
    );
}

#[test]
fn another_provider_needs_its_own_model() {
    let sandbox = boxed();
    for worker in [
        "",
        "worker: { model: claude-sonnet }",
        "worker: { provider: openai, model: gpt-sol }",
    ] {
        let other = if worker.contains("openai") {
            "anthropic"
        } else {
            "google"
        };
        let (out, r) = sandbox.roles(&format!("{worker}\nworker_2: {{ provider: {other} }}"));
        assert_eq!(out.code, 1, "{worker}");
        let error = text(&workers(&r)[1]["error"]);
        assert!(
            error.starts_with("roles.yaml line 2: role \"worker_2\": provider changed to ")
                && error.contains("without a model"),
            "{worker}: {error}"
        );
    }
}

#[test]
fn worker_3_alone_leaves_worker_2_a_copy() {
    let r = ok(&boxed(), "worker_3: { provider: openai, model: gpt-sol }\n");
    assert_eq!(
        workers(&r),
        &vec![sonnet("high"), sonnet("high"), sol("high")]
    );
}

#[test]
fn a_worker_above_the_count_is_an_error_on_its_line() {
    let sandbox = boxed();
    let (out, r) = sandbox.roles("worker_2: { effort: low }\nworker: { count: 1 }");
    assert_eq!(out.code, 1);
    assert_eq!(r["workers"], json!([]));
    assert_eq!(
        r["errors"],
        json!(["roles.yaml line 1: role \"worker_2\": count is 1, so this worker never runs; valid: a count of at least 2, or no worker_2 line"])
    );
}

#[test]
fn worker_4_is_an_unknown_role() {
    let (_, r) = boxed().roles("worker_4: { effort: low }");
    let errors = joined(&r["errors"]);
    assert!(
        errors.contains("role \"worker_4\": unknown role")
            && errors.ends_with("worker, worker_2, worker_3"),
        "{errors}"
    );
}

#[test]
fn a_work_pin_counts_for_the_copies_but_not_for_a_written_worker() {
    let sandbox = boxed();
    sandbox.write(
        "home/.config/agent-cast/defaults.md",
        "work: codex/gpt-6.2-astra\n",
    );
    let pinned = target("codex", "gpt-6.2-astra", "reasoningEffort", "high");
    let r = ok(&sandbox, "");
    assert_eq!(workers(&r), &vec![pinned.clone(), pinned.clone()]);

    let r = ok(&sandbox, "worker_3: { effort: low }");
    assert_eq!(
        workers(&r),
        &vec![pinned.clone(), pinned, sonnet("low")],
        "{r}"
    );
}

#[test]
fn an_unavailable_worker_2_fails_alone() {
    let (out, r) = boxed().roles("worker_2: { model: claude-ghost }");
    assert_eq!(out.code, 1);
    assert_eq!(r["ok"], json!(false));
    assert_eq!(workers(&r)[0], sonnet("high"));
    assert_eq!(r["scenes"]["work"], sonnet("high"));
    assert_eq!(r["errors"], json!([workers(&r)[1]["error"]]));
    assert!(text(&workers(&r)[1]["error"])
        .starts_with("roles.yaml line 1: role \"worker_2\": model family \"claude-ghost\""));
}

#[test]
fn a_failing_worker_is_reported_once_and_not_once_per_copy() {
    let (_, r) = boxed().roles("worker: { model: claude-ghost, count: 3 }");
    assert_eq!(r["errors"].as_array().unwrap().len(), 1, "{r}");
    assert_eq!(workers(&r), &vec![r["scenes"]["work"].clone(); 3]);
}

/// The warnings that mention this worker.
fn about<'a>(r: &'a Value, name: &str) -> Vec<&'a str> {
    let named = format!("\"{name}\"");
    r["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(text)
        .filter(|w| w.contains(&named))
        .collect()
}

#[test]
fn every_written_worker_is_held_to_the_rules_and_a_copy_adds_no_warning() {
    let sandbox = boxed();
    // reviewer is on codex, the lead is claude-opus.
    let r = ok(&sandbox, "worker_2: { provider: openai, model: gpt-sol }");
    assert_eq!(
        about(&r, "worker_2"),
        ["role \"reviewer\" is on codex, the same provider as role \"worker_2\": this weakens the rule that it differs from the worker; following roles.yaml"]
    );
    assert!(about(&r, "worker").is_empty(), "{r}");

    let r = ok(&sandbox, "worker_3: { model: claude-opus }");
    assert_eq!(
        about(&r, "worker_3"),
        ["roles \"worker_3\" and \"lead\" use the same claudeAgent model (claude-opus-5-6): this weakens the independence of the build from the lead; following roles.yaml"]
    );

    let r = ok(&sandbox, "worker: { model: claude-opus, count: 3 }");
    assert_eq!(r["warnings"].as_array().unwrap().len(), 1, "{r}");
}

#[test]
fn todays_cast_with_three_workers_gives_no_warning() {
    let r = ok(&boxed(), "worker: { count: 3 }");
    assert_eq!(r["warnings"], json!([]));
}

#[test]
fn validate_checks_the_extra_worker_lines() {
    let sandbox = boxed();
    let file = "home/.config/agent-cast/roles.yaml";
    sandbox.write(file, "worker_2: { model: claude-ghost }\n");
    let report = sandbox.run(&["validate"]).json();
    let errors = joined(&report["errors"]);
    assert!(errors.contains("role \"worker_2\""), "{errors}");

    sandbox.write(file, "worker_2: { provider: openai, model: gpt-sol }\n");
    let report = sandbox.run(&["validate"]).json();
    assert!(
        joined(&report["warnings"]).contains("role \"worker_2\""),
        "{report}"
    );

    // Without T3's list the line is still read against the worker role.
    let empty = TempDir::new("empty");
    sandbox.write(file, "worker_2: { effort: low }\n");
    let report = output(
        sandbox
            .command(&sandbox.exe())
            .arg("validate")
            .env("T3CODE_HOME", &empty.0),
    )
    .json();
    let errors = joined(&report["errors"]);
    assert!(
        errors.contains("role \"worker_2\": T3's list for \"claudeAgent\" could not be read, so the family \"claude-sonnet\""),
        "{errors}"
    );
}

/// Both ways to write a numbered line that gives no field.
fn empty_lines(name: &str) -> [String; 2] {
    [format!("{name}: {{}}"), format!("{name}:")]
}

#[test]
fn an_empty_numbered_line_counts_as_a_copy_of_worker_as_written() {
    let sandbox = boxed();
    for (name, number) in [("worker_2", 2), ("worker_3", 3)] {
        for line in empty_lines(name) {
            let r = ok(&sandbox, &format!("worker: {{ effort: low }}\n{line}"));
            assert_eq!(workers(&r), &vec![sonnet("low"); number], "{line}");
            assert!(r["roles"].get(name).is_none());

            let (_, r) = sandbox.roles(&format!("{line}\nworker: {{ count: 1 }}"));
            assert_eq!(r["workers"], json!([]), "{line}");
            assert_eq!(
                r["errors"],
                json!([format!(
                    "roles.yaml line 1: role \"{name}\": count is 1, so this worker never runs; valid: a count of at least {number}, or no {name} line"
                )])
            );
        }
    }
}

#[test]
fn an_empty_numbered_line_follows_worker_and_not_a_pin() {
    let sandbox = boxed();
    sandbox.write(
        "home/.config/agent-cast/defaults.md",
        "work: codex/gpt-6.2-astra\n",
    );
    let pinned = target("codex", "gpt-6.2-astra", "reasoningEffort", "high");
    for line in empty_lines("worker_3") {
        let r = ok(&sandbox, &line);
        assert_eq!(
            workers(&r),
            &vec![pinned.clone(), pinned.clone(), sonnet("high")],
            "{line}"
        );
    }
    // The pin moved `worker` away from the lead's model; the empty line still runs on it.
    let r = ok(&sandbox, "worker: { model: claude-opus }\nworker_2: {}");
    assert_eq!(about(&r, "worker_2").len(), 1, "{r}");
    assert!(about(&r, "worker_2")[0].ends_with("following roles.yaml"));
}

#[test]
fn an_empty_numbered_line_reports_nothing_twice() {
    let sandbox = boxed();
    let (_, r) = sandbox.roles("worker: { model: claude-ghost }\nworker_2: {}\nworker_3:");
    assert_eq!(r["errors"].as_array().unwrap().len(), 1, "{r}");
    assert_eq!(workers(&r), &vec![r["scenes"]["work"].clone(); 3]);

    let r = ok(
        &sandbox,
        "worker: { model: claude-opus }\nworker_2: {}\nworker_3: {}",
    );
    assert_eq!(r["warnings"].as_array().unwrap().len(), 1, "{r}");

    // Neither does `validate`, also without T3's list.
    let file = "home/.config/agent-cast/roles.yaml";
    sandbox.write(file, "worker: { model: claude-opus }\nworker_2: {}\n");
    let report = sandbox.run(&["validate"]).json();
    assert!(
        !joined(&report["warnings"]).contains("worker_2"),
        "{report}"
    );
    let empty = TempDir::new("empty");
    let report = output(
        sandbox
            .command(&sandbox.exe())
            .arg("validate")
            .env("T3CODE_HOME", &empty.0),
    )
    .json();
    assert!(!joined(&report["errors"]).contains("worker_2"), "{report}");
}

#[test]
fn an_empty_line_of_another_role_still_does_nothing() {
    let sandbox = boxed();
    let (_, none) = sandbox.roles("");
    for yaml in ["worker: {}", "worker:", "reviewer: {}", "lead:"] {
        assert_eq!(sandbox.roles(yaml).1, none, "{yaml}");
    }
}
