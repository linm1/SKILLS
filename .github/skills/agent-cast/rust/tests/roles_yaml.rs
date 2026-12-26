//! roles.yaml: what it accepts, what it refuses, and on which line.
mod common;

use common::*;
use serde_json::{json, Value};

fn boxed() -> Sandbox {
    let sandbox = Sandbox::new();
    sandbox.standard_caches();
    sandbox
}

fn baseline(name: &str) -> Value {
    let file = bundle().parent().unwrap().join("baseline").join(name);
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

/// The baseline plus the new role, which casts like the planner.
fn assert_todays_cast(out: &Value) {
    let mut expected = baseline("resolve-live.json");
    expected["roles"]["second_reviewer"] = expected["roles"]["planner"].clone();
    assert_eq!(out["roles"], expected["roles"]);
    assert_eq!(out["scenes"], expected["scenes"]);
    assert_eq!(out["errors"], json!([]));
    assert_eq!(out["warnings"], json!([]));
}

fn baseline_caches(sandbox: &Sandbox) {
    let caps = baseline("capabilities.json");
    for p in caps["providers"].as_array().unwrap() {
        let id = text(&p["providerInstanceId"]);
        let models: Vec<Value> = p["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| {
                let descriptors: Vec<Value> = m["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|o| {
                        let values: Vec<Value> = o["values"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|v| json!({"id": v}))
                            .collect();
                        let kind = if o["values"].is_array() {
                            "select"
                        } else {
                            "boolean"
                        };
                        json!({"id": o["id"], "type": kind, "options": values})
                    })
                    .collect();
                json!({"slug": m["id"], "capabilities": {"optionDescriptors": descriptors}})
            })
            .collect();
        let cache = json!({"instanceId": id, "enabled": true, "status": "ready", "models": models});
        sandbox.write(&format!("home/.t3/caches/{id}.json"), &cache.to_string());
    }
}

#[test]
fn the_shipped_example_is_todays_cast_with_no_warning() {
    let sandbox = Sandbox::new();
    baseline_caches(&sandbox);
    let example = std::fs::read_to_string(bundle().join("roles.example.yaml")).unwrap();
    let (_, out) = sandbox.roles(&example);
    assert_todays_cast(&out);
}

#[test]
fn without_roles_yaml_the_cast_equals_the_baseline() {
    let sandbox = Sandbox::new();
    baseline_caches(&sandbox);
    assert_todays_cast(&sandbox.run(&["resolve"]).json());

    let caps = bundle()
        .parent()
        .unwrap()
        .join("baseline")
        .join("capabilities.json");
    let out = sandbox
        .run(&["resolve", "--capabilities", caps.to_str().unwrap()])
        .json();
    let mut expected = baseline("resolve-caps.json");
    expected["roles"]["second_reviewer"] = expected["roles"]["planner"].clone();
    assert_eq!(out["roles"], expected["roles"]);
    assert_eq!(out["scenes"], expected["scenes"]);
}

#[test]
fn roles_move_between_providers_including_a_fourth_with_its_own_option_id() {
    let sandbox = boxed();
    sandbox.cache(
        "grok",
        "Grok Build",
        &[
            ("grok-4-code", Some(("reasoning_effort", &["low", "high"]))),
            ("grok-3-code", None),
        ],
    );
    let (out, r) = sandbox.roles(
        "lead: { provider: openai, model: gpt-astra, effort: low }\n\
         worker: { provider: ANTHROPIC, model: claude-fable }\n\
         fact_check: { provider: google, model: gemini-neon, effort: medium }\n\
         reviewer: { provider: Grok Build, model: grok-code }\n",
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        r["roles"]["lead"],
        json!({"providerInstanceId": "codex", "model": "gpt-6.3-astra", "options": {"reasoningEffort": "low"}})
    );
    assert_eq!(
        r["roles"]["worker"],
        json!({"providerInstanceId": "claudeAgent", "model": "claude-fable-5-2", "options": {"effort": "high"}})
    );
    assert_eq!(
        r["roles"]["fact_check"],
        json!({"providerInstanceId": "antigravity", "model": "gemini-4-neon", "options": {"thought_level": "medium"}})
    );
    assert_eq!(
        r["roles"]["reviewer"],
        json!({"providerInstanceId": "grok", "model": "grok-4-code", "options": {"reasoning_effort": "high"}})
    );
    assert_eq!(
        r["scenes"]["review"], r["roles"]["reviewer"],
        "scenes follow their role"
    );
}

#[test]
fn an_invented_provider_and_option_id_need_no_code_change() {
    let sandbox = boxed();
    sandbox.cache(
        "zephyr_1",
        "Zephyr",
        &[("zz-9-large", Some(("thinking_depth", &["shallow", "deep"])))],
    );
    let (out, r) = sandbox.roles("worker: { provider: zephyr, model: zz-large, effort: DEEP }\n");
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        r["roles"]["worker"],
        json!({"providerInstanceId": "zephyr_1", "model": "zz-9-large", "options": {"thinking_depth": "deep"}})
    );
}

#[test]
fn block_form_quotes_comments_bom_and_crlf_are_read() {
    let sandbox = boxed();
    let (out, r) = sandbox.roles(
        "\u{feff}---\r\n# a comment\r\n\r\nworker:\r\n  provider: \"openai\"   # trailing\r\n  model: 'GPT-6.2-SOL'\r\n  effort: default\r\nlead:\r\nreviewer: {}\r\n",
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        r["roles"]["worker"],
        json!({"providerInstanceId": "codex", "model": "gpt-6.2-sol"})
    );
    assert_eq!(r["roles"]["lead"]["model"], "claude-opus-5-6");
}

#[test]
fn a_left_out_effort_the_model_lacks_is_a_warning_not_an_error() {
    let sandbox = boxed();
    let (out, r) = sandbox.roles("worker: { provider: google, model: gemini-pro-orchestrator }\n");
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(r["roles"]["worker"].get("options").is_none());
    assert!(
        joined(&r["warnings"]).contains("does not offer effort \"high\""),
        "{r}"
    );
}

fn has_all(r: &Value, yaml: &str, needles: &[&str]) {
    let errors = joined(&r["errors"]);
    for needle in needles {
        assert!(
            errors.contains(needle),
            "{yaml:?}: missing {needle:?} in {errors}"
        );
    }
}

/// A mistake in the file itself stops everything, naming the line.
fn refused(yaml: &str, needles: &[&str]) {
    let (out, r) = boxed().roles(yaml);
    assert_eq!(out.code, 1, "{yaml:?} was accepted: {r}");
    assert_eq!(r["ok"], json!(false));
    assert_eq!(r["roles"], json!({}), "{yaml:?}");
    assert_eq!(r["scenes"], json!({}), "{yaml:?}");
    has_all(&r, yaml, needles);
    assert!(
        out.stderr.contains("ERROR: roles.yaml line "),
        "{}",
        out.stderr
    );
}

/// A worker line that is written correctly but cannot run stops the worker only, never silently.
fn worker_refused(yaml: &str, needles: &[&str]) {
    let (out, r) = boxed().roles(yaml);
    assert_eq!(out.code, 1, "{yaml:?} was accepted: {r}");
    assert_eq!(r["ok"], json!(false));
    has_all(&r, yaml, needles);
    assert_eq!(
        r["errors"].as_array().unwrap().len(),
        1,
        "reported once: {r}"
    );
    for target in [&r["roles"]["worker"], &r["scenes"]["work"]] {
        assert_eq!(target["error"], r["errors"][0], "{yaml:?}");
        assert!(target.get("model").is_none(), "{yaml:?}");
    }
    let mut expected = boxed().run(&["resolve"]).json();
    expected["roles"]["worker"] = r["roles"]["worker"].clone();
    expected["scenes"]["work"] = r["scenes"]["work"].clone();
    assert_eq!(r["roles"], expected["roles"], "the other roles still run");
    assert_eq!(r["scenes"], expected["scenes"]);
}

#[test]
fn every_broken_shape_names_its_line_and_shows_an_example() {
    let example = "valid: reviewer: { provider: openai, model: gpt-sol, effort: high }";
    for (yaml, line) in [
        ("# c\nworker { model: gpt-sol }", 2),
        ("worker:{ model: gpt-sol }", 1),
        ("worker: { model: gpt-sol", 1),
        ("worker: { model: gpt-sol }\nlead: {\n  effort: low\n}", 2),
        ("worker:\n\tmodel: gpt-sol", 2),
        ("worker:\n  - model", 2),
        ("- worker", 1),
        ("worker: &a { model: gpt-sol }", 1),
        ("worker: *a", 1),
        ("worker: gpt-sol", 1),
        ("worker: { model: { a: b } }", 1),
        ("worker: { model: [gpt-sol] }", 1),
        ("worker: { model:gpt-sol }", 1),
        ("worker: { model: \"gpt-sol }", 1),
        ("worker: { model: gpt-sol, }", 1),
        ("worker: { model: !x gpt-sol }", 1),
        ("worker:\n  model: gpt-sol\n    effort: low", 3),
        ("  model: gpt-sol", 1),
        ("worker: { model: gpt-sol }\n  effort: low", 2),
        ("worker:\n  model: a: b", 2),
    ] {
        refused(yaml, &[&format!("roles.yaml line {line}: "), example]);
    }
}

#[test]
fn every_wrong_value_names_its_line_and_the_choices() {
    let roles = "valid: astra_deep, fact_check, lead, options, planner, reviewer, scout_antigravity, scout_claude, second_reviewer, worker";
    refused(
        "builder: { model: gpt-sol }",
        &["line 1: role \"builder\": unknown role", roles],
    );
    refused(
        "worker: { effort: low }\nworker: { effort: high }",
        &["line 2: role \"worker\": role is written twice; valid: each role once"],
    );
    refused(
        "worker: { effort: low, effort: low }",
        &["line 1", "field \"effort\" is written twice"],
    );
    refused(
        "worker:\n  speed: fast",
        &["line 2: role \"worker\": unknown field \"speed\"; valid: provider, model, effort"],
    );
    worker_refused(
        "worker: { provider: mistral, model: x-1 }",
        &[
            "line 1: role \"worker\": unknown provider \"mistral\"; valid: ",
            "codex (Codex, openai)",
        ],
    );
    worker_refused(
        "\nworker:\n  provider: openai",
        &[
            "line 3: role \"worker\": provider changed to \"codex\" without a model",
            "gpt-6.2-sol",
        ],
    );
    worker_refused(
        "worker: { model: claude-opus-4-0 }",
        &[
            "model \"claude-opus-4-0\" is not listed by \"claudeAgent\"",
            "claude-opus-5-6",
        ],
    );
    worker_refused(
        "worker:\n  model: claude-ghost",
        &[
            "line 2: role \"worker\": model family \"claude-ghost\" is not listed",
            "claude-fable-5-2",
        ],
    );
    worker_refused(
        "worker: { effort: turbo }",
        &["effort \"turbo\" is not offered by claude-sonnet-5-6; valid: low, medium, high, xhigh, max, default"],
    );
    worker_refused(
        "worker: { provider: google, model: gemini-pro-orchestrator, effort: high }",
        &[
            "gemini-pro-orchestrator has no effort option",
            "valid: default",
        ],
    );
    refused(
        "worker: { speed: 1 }\nnobody: {}\nlead { model: claude-ghost }",
        &["line 1", "line 2", "line 3"],
    );
}

#[test]
fn a_disabled_or_unready_provider_is_named_as_such() {
    let sandbox = boxed();
    for (id, enabled, status, said) in [
        ("off", false, "ready", "is disabled"),
        ("slow", true, "error", "is not ready (status \"error\")"),
    ] {
        let cache = json!({"instanceId": id, "enabled": enabled, "status": status, "models": [{"slug": "m-1"}]});
        sandbox.write(&format!("home/.t3/caches/{id}.json"), &cache.to_string());
        let (out, r) = sandbox.roles(&format!("worker: {{ provider: {id}, model: m-1 }}\n"));
        assert_eq!(out.code, 1);
        assert!(joined(&r["errors"]).contains(said), "{r}");
    }
}

#[test]
fn a_display_name_shared_by_two_providers_lists_both_ids() {
    let sandbox = boxed();
    sandbox.cache("work_a", "Work", &[("w-1", None)]);
    sandbox.cache("work_b", "Work", &[("w-1", None)]);
    let (out, r) = sandbox.roles("worker: { provider: work, model: w-1 }\n");
    assert_eq!(out.code, 1);
    assert!(joined(&r["errors"]).contains("work_a, work_b"), "{r}");
}

#[test]
fn a_retired_exact_model_and_a_retired_family_name_the_line() {
    worker_refused(
        "\n\nworker: { model: claude-sonnet-4-0 }",
        &[
            "roles.yaml line 3",
            "claude-sonnet-4-0",
            "claude-sonnet-5-6",
        ],
    );
    worker_refused(
        "worker: { model: claude-retired }",
        &["roles.yaml line 1", "claude-retired", "claude-sonnet-5-6"],
    );
}

#[test]
fn a_default_role_that_cannot_resolve_is_no_error_once_overridden() {
    let sandbox = boxed();
    sandbox.set_default(
        "astra_deep",
        "provider: openai, model: gpt-gone, effort: high",
    );
    assert_eq!(sandbox.run(&["resolve"]).code, 1);
    let (out, _) = sandbox.roles("astra_deep: { model: gpt-astra }\n");
    assert_eq!(out.code, 0, "{}", out.stderr);
}

#[test]
fn the_default_cast_comes_only_from_the_example_file() {
    let sandbox = boxed();
    // A leftover roles block in casting.json has no say.
    let mut casting = sandbox.casting();
    casting["roles"] = json!({"worker": {"providerInstanceId": "codex", "family": "gpt-sol"}});
    sandbox.set_casting(&casting);
    let r = sandbox.run(&["resolve"]).json();
    assert_eq!(r["roles"]["worker"]["model"], "claude-sonnet-5-6", "{r}");

    for (fields, needle) in [
        ("provider: nobody, model: gpt-sol", "no usable provider"),
        ("provider: openai", "no usable model"),
        ("provider openai", "roles.example.yaml"),
    ] {
        let sandbox = boxed();
        sandbox.set_default("worker", fields);
        let out = sandbox.run(&["resolve"]);
        let r = out.json();
        assert_eq!((out.code, &r["roles"]), (1, &json!({})), "{fields}");
        assert!(joined(&r["errors"]).contains(needle), "{fields}: {r}");
    }
    let sandbox = boxed();
    std::fs::remove_file(sandbox.root().join("roles.example.yaml")).unwrap();
    let r = sandbox.run(&["resolve"]).json();
    assert!(joined(&r["errors"]).contains("roles.example.yaml"), "{r}");
}

#[test]
fn an_unreadable_list_passes_an_exact_model_unchecked() {
    let sandbox = boxed();
    sandbox.write("home/.t3/caches/codex.json", "not json");
    let yaml = "fact_check: { model: gpt-9-new }\nastra_deep: { model: gpt-9-new, effort: default }\nreviewer: { model: gpt-9-new, effort: max }\n";
    let (_, r) = sandbox.roles(yaml);
    assert_eq!(r["ok"], json!(true), "{r}");
    assert_eq!(
        r["roles"]["fact_check"],
        json!({"providerInstanceId": "codex", "model": "gpt-9-new", "options": {"reasoningEffort": "high"}})
    );
    assert_eq!(
        r["roles"]["reviewer"]["options"],
        json!({"reasoningEffort": "max"})
    );
    assert!(r["roles"]["astra_deep"].get("options").is_none());
    assert!(
        joined(&r["warnings"]).contains("could not be read, so nothing was checked"),
        "{r}"
    );
}

#[test]
fn an_unreadable_list_with_no_known_effort_option_leaves_effort_out() {
    let sandbox = boxed();
    sandbox.write(
        "home/.t3/caches/newone.json",
        r#"{"instanceId":"newone","enabled":true}"#,
    );
    let (_, r) = sandbox.roles("worker: { provider: newone, model: n-1, effort: high }\n");
    assert_eq!(
        r["roles"]["worker"],
        json!({"providerInstanceId": "newone", "model": "n-1"}),
        "{r}"
    );
    assert!(joined(&r["warnings"]).contains("effort is left out"), "{r}");
}

#[test]
fn an_unreadable_list_cannot_resolve_a_family() {
    let sandbox = boxed();
    sandbox.write(
        "home/.t3/caches/codex.json",
        r#"{"instanceId":"codex","enabled":true,"status":"ready","models":[{}]}"#,
    );
    let (out, r) = sandbox.roles("reviewer: { model: gpt-sol }\n");
    assert_eq!(out.code, 1);
    assert!(joined(&r["errors"]).contains("exact model name"), "{r}");
    let r = sandbox.run(&["resolve"]).json();
    assert!(
        text(&r["roles"]["reviewer"]["error"]).contains("exact model name in roles.yaml"),
        "{r}"
    );
    assert_eq!(
        r["roles"]["lead"]["model"], "claude-opus-5-6",
        "other providers still resolve"
    );
}

#[test]
fn no_caches_folder_at_all_accepts_exact_models_only() {
    let sandbox = Sandbox::new();
    let (_, r) =
        sandbox.roles("lead: { model: claude-opus-5-6 }\nplanner: { model: gemini-4-neon }\n");
    assert_eq!(r["roles"]["lead"]["model"], "claude-opus-5-6", "{r}");
    assert_eq!(
        r["roles"]["planner"]["options"],
        json!({"thought_level": "high"})
    );
    assert_eq!(r["ok"], json!(false), "the other roles are families");
}

#[test]
fn roles_yml_without_roles_yaml_asks_for_a_rename() {
    let sandbox = boxed();
    sandbox.write(
        "home/.config/agent-cast/roles.yml",
        "worker: { effort: low }\n",
    );
    let out = sandbox.run(&["resolve"]);
    assert_eq!(out.code, 1);
    assert!(
        out.stderr.contains("rename it to roles.yaml"),
        "{}",
        out.stderr
    );
    sandbox.write(
        "home/.config/agent-cast/roles.yaml",
        "worker: { effort: low }\n",
    );
    let r = sandbox.run(&["resolve"]).json();
    assert_eq!(
        r["roles"]["worker"]["options"],
        json!({"effort": "low"}),
        "the default place is read"
    );
}

#[test]
fn a_named_file_that_cannot_be_read_is_an_error() {
    let sandbox = boxed();
    for flag in ["--capabilities", "--roles", "--defaults"] {
        let out = sandbox.run(&["resolve", flag, "nowhere.txt"]);
        assert_eq!(out.code, 1, "{flag}");
        assert_eq!(out.json()["roles"], json!({}), "{flag}");
    }
}

#[test]
fn a_provider_added_later_cannot_take_over_an_alias() {
    let sandbox = boxed();
    sandbox.cache(
        "newcomer",
        "OpenAI",
        &[("gpt-9-sol", Some(("reasoningEffort", &["high"])))],
    );
    let (_, r) = sandbox.roles("reviewer: { provider: openai, model: gpt-sol }\n");
    assert_eq!(r["roles"]["reviewer"]["providerInstanceId"], "codex", "{r}");
    let listed = sandbox.run(&["models"]).stdout;
    assert!(listed.contains("provider names: newcomer\n"), "{listed}");
}

#[test]
fn a_default_file_that_is_there_but_cannot_be_read_is_an_error() {
    for name in ["roles.yaml", "defaults.md"] {
        let sandbox = boxed();
        sandbox.write("home/.config/agent-cast/keep", "");
        link(
            &sandbox.path(&format!("home/.config/agent-cast/{name}")),
            &sandbox.path("offline"),
        );
        let out = sandbox.run(&["resolve"]);
        assert_eq!(out.code, 1, "{name}");
        assert_eq!(out.json()["roles"], json!({}), "{name}");
        assert!(out.stderr.contains(name), "{}", out.stderr);
    }
}

#[test]
fn a_no_break_space_is_refused_and_not_trimmed_away() {
    refused(
        "worker: { model: gpt-sol\u{a0} }",
        &["line 1", "special spaces"],
    );
    refused(
        "worker:\n  effort: low\u{a0}",
        &["line 2", "special spaces"],
    );
}

#[test]
fn a_config_folder_that_is_offline_is_an_error() {
    let sandbox = boxed();
    sandbox.write("home/.config/keep", "");
    link(
        &sandbox.path("home/.config/agent-cast"),
        &sandbox.path("offline"),
    );
    let out = sandbox.run(&["resolve"]);
    assert_eq!(out.code, 1, "{}", out.stdout);
    assert_eq!(out.json()["roles"], json!({}));
}
