//! Independence warnings, precedence, catalog filters and the command line.
mod common;

use common::*;
use serde_json::{json, Value};

const DEFAULT: &str = "skill default: ask the user before using it";
const CUSTOM: &str = "following roles.yaml";
const PINNED: &str = "following defaults.md";

fn boxed() -> Sandbox {
    let sandbox = Sandbox::new();
    sandbox.standard_caches();
    sandbox
}

fn warned(r: &Value, needle: &str, ending: &str) {
    let list: Vec<&str> = r["warnings"].as_array().unwrap().iter().map(text).collect();
    assert!(
        list.iter()
            .any(|w| w.contains(needle) && w.ends_with(ending)),
        "no warning with {needle:?} ending {ending:?} in {list:#?}"
    );
}

#[test]
fn a_role_on_the_leads_provider_warns() {
    let (out, r) = boxed().roles("fact_check: { provider: anthropic, model: claude-haiku }\n");
    assert_eq!((out.code, r["ok"].clone()), (0, json!(true)));
    warned(&r, "role \"fact_check\" is on claudeAgent", CUSTOM);
    assert!(
        out.stderr.contains("WARNING: role \"fact_check\""),
        "{}",
        out.stderr
    );
}

#[test]
fn a_reviewer_on_the_workers_provider_warns() {
    let (_, r) = boxed().roles("worker: { provider: openai, model: gpt-sol }\n");
    warned(
        &r,
        "role \"reviewer\" is on codex, the same provider as role \"worker\"",
        CUSTOM,
    );
}

#[test]
fn a_worker_on_the_leads_model_warns() {
    let (_, r) = boxed().roles("worker: { model: claude-opus }\n");
    warned(
        &r,
        "roles \"worker\" and \"lead\" use the same claudeAgent model (claude-opus-5-6)",
        CUSTOM,
    );
}

#[test]
fn both_scouts_on_one_provider_warns() {
    let (_, r) = boxed().roles("scout_antigravity: { provider: anthropic, model: claude-fable }\n");
    warned(
        &r,
        "parallel scouts \"scout_claude\" and \"scout_antigravity\" are all on claudeAgent",
        CUSTOM,
    );
}

#[test]
fn another_lead_on_the_command_line_warns_and_is_the_one_compared_with() {
    let sandbox = boxed();
    let r = sandbox
        .run(&["resolve", "--lead", "openai/gpt-6.2-sol"])
        .json();
    assert_eq!(r["ok"], json!(true), "{r}");
    warned(&r, "lead does not change a running thread", DEFAULT);
    warned(&r, "role \"fact_check\" is on codex", DEFAULT);
    let same = sandbox
        .run(&["resolve", "--lead", "anthropic/claude-opus-5-6"])
        .json();
    assert_eq!(same["warnings"], json!([]));
}

#[test]
fn a_lead_model_on_the_command_line_is_compared_with_the_worker() {
    let r = boxed()
        .run(&["resolve", "--lead", "claudeAgent/claude-sonnet-5-6"])
        .json();
    warned(
        &r,
        "roles \"worker\" and \"lead\" use the same claudeAgent model",
        DEFAULT,
    );
}

#[test]
fn a_skill_default_that_weakens_a_rule_says_to_ask_first() {
    let sandbox = boxed();
    sandbox.set_default(
        "reviewer",
        "provider: anthropic, model: claude-sonnet, effort: high",
    );
    let r = sandbox.run(&["resolve"]).json();
    warned(
        &r,
        "role \"reviewer\" is on claudeAgent, the same provider as the lead",
        DEFAULT,
    );
}

#[test]
fn lead_on_the_command_line_drives_the_pin_check() {
    let sandbox = boxed();
    let pin = sandbox.write("pins.md", "review: codex/gpt-6.2-astra\n");
    assert_eq!(sandbox.run(&["resolve", "--defaults", &pin]).code, 0);
    let out = sandbox.run(&["resolve", "--defaults", &pin, "--lead", "openai"]);
    assert!(text(&out.json()["scenes"]["review"]["error"]).contains("G1"));
}

#[test]
fn a_pin_beats_a_customised_role_and_says_so() {
    let sandbox = boxed();
    let roles = sandbox.write(
        "roles.yaml",
        "reviewer: { model: gpt-astra, effort: low }\n",
    );
    let pin = sandbox.write(
        "home/.config/agent-cast/defaults.md",
        "review: codex/gpt-6-luna\n",
    );
    let r = sandbox
        .run(&["resolve", "--roles", &roles, "--defaults", &pin])
        .json();
    assert_eq!(r["roles"]["reviewer"]["model"], "gpt-6.3-astra");
    assert_eq!(
        r["scenes"]["review"],
        json!({"providerInstanceId": "codex", "model": "gpt-6-luna", "options": {"reasoningEffort": "high"}}),
        "slot and effort come from the default cast"
    );
    let warnings = joined(&r["warnings"]);
    assert!(
        warnings.contains("defaults.md pins scene \"review\" to codex/gpt-6-luna"),
        "{warnings}"
    );
    assert!(
        warnings.contains("roles.yaml line 1: role \"reviewer\""),
        "{warnings}"
    );
    let default_place = sandbox.run(&["resolve", "--roles", &roles]).json();
    assert_eq!(
        default_place["scenes"]["review"]["model"], "gpt-6-luna",
        "the default defaults.md is read"
    );
}

#[test]
fn a_scout_pin_keeps_the_other_slot_on_roles_yaml() {
    let sandbox = boxed();
    let roles = sandbox.write("roles.yaml", "scout_antigravity: { model: gemini-neon }\n");
    let pin = sandbox.write("pins.md", "scout: claudeAgent/claude-haiku-5-5\n");
    let r = sandbox
        .run(&["resolve", "--roles", &roles, "--defaults", &pin])
        .json();
    assert_eq!(r["scenes"]["scout"][1]["model"], "gemini-4-neon", "{r}");
    assert_eq!(r["warnings"], json!([]));
}

#[test]
fn hidden_models_and_prompt_only_values_are_dropped_and_other_files_stay_closed() {
    let sandbox = boxed();
    let cache = json!({"instanceId": "claudeAgent", "enabled": true, "status": "ready", "models": [
        {"slug": "claude-opus-6", "capabilities": {"optionDescriptors": [
            {"id": "effort", "type": "select", "options": [{"id": "high"}, {"id": "magic"}], "promptInjectedValues": ["magic"]}
        ]}},
        {"slug": "claude-sonnet-6"},
        {"slug": "claude-haiku-6"}
    ]});
    sandbox.write("home/.t3/caches/claudeAgent.json", &cache.to_string());
    let bait = json!({"instanceId": "acp-auth-x", "enabled": true, "status": "ready", "models": [{"slug": "a-1"}]});
    sandbox.write("home/.t3/caches/acp-auth-x.json", &bait.to_string());
    let bait = json!({"instanceId": "codex-local-probe", "enabled": true, "status": "ready", "models": []});
    sandbox.write("home/.t3/caches/codex-local-probe.json", &bait.to_string());
    let stranger = json!({"instanceId": "someone", "enabled": true, "status": "ready", "models": [{"slug": "claude-opus-9"}]});
    sandbox.write("home/.t3/caches/copy.json", &stranger.to_string());
    let (_, r) = sandbox.roles("lead: { effort: magic }\n");
    assert!(joined(&r["errors"]).contains("valid: high, default"), "{r}");
    let listed = sandbox.run(&["models"]);
    assert_eq!(listed.code, 0, "{}", listed.stderr);
    for absent in ["magic", "acp-auth", "probe", "claude-opus-9", "someone"] {
        assert!(
            !listed.stdout.contains(absent),
            "{absent} in {}",
            listed.stdout
        );
    }
}

#[test]
fn models_lists_names_ids_families_and_effort_values() {
    let sandbox = boxed();
    let cache = json!({"instanceId": "grok", "enabled": false, "status": "disabled", "models": [{"slug": "grok-4"}]});
    sandbox.write("home/.t3/caches/grok.json", &cache.to_string());
    let out = sandbox.run(&["models"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    for needle in [
        "provider names: codex, Codex, openai",
        "families: gpt-astra, gpt-luna, gpt-sol",
        "gpt-6.2-sol: low, medium, high, xhigh, max, default",
        "gemini-pro-orchestrator: default",
    ] {
        assert!(
            out.stdout.contains(needle),
            "{needle:?} not in {}",
            out.stdout
        );
    }
    assert!(
        !out.stdout.contains("grok"),
        "a provider that cannot run is not offered"
    );
}

#[test]
fn a_wrong_command_line_prints_usage_and_exits_2() {
    let sandbox = Sandbox::new();
    for args in [
        &[][..],
        &["frobnicate"],
        &["resolve", "--nope", "x"],
        &["resolve", "--roles"],
        &["resolve", "--roles", "--lead"],
        &["resolve", "extra"],
        &["install", "x"],
        &["models", "x"],
        &["fingerprint", "a", "b"],
        &["validate", "--root"],
    ] {
        let out = sandbox.run(args);
        assert_eq!(out.code, 2, "{args:?}");
        assert!(out.stderr.starts_with("usage:"), "{args:?}: {}", out.stderr);
        assert!(out.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn a_lead_set_in_roles_yaml_drives_the_pin_check() {
    let sandbox = boxed();
    let roles = sandbox.write(
        "roles.yaml",
        "lead: { provider: openai, model: gpt-astra }\n",
    );
    let resolve = |pin: &str| {
        let pin = sandbox.write("pins.md", pin);
        sandbox
            .run(&["resolve", "--roles", &roles, "--defaults", &pin])
            .json()
    };
    let r = resolve("plan: codex/gpt-6.2-sol\n");
    assert!(
        text(&r["scenes"]["plan"]["error"]).contains("breaks G1"),
        "{r}"
    );
    let r = resolve("plan: claudeAgent/claude-opus-5-6\n");
    assert_eq!(r["scenes"]["plan"]["model"], "claude-opus-5-6", "{r}");
}

/// `resolve` with this roles.yaml and this defaults.md.
fn pinned(roles: &str, pins: &str) -> Value {
    let sandbox = boxed();
    let roles = sandbox.write("roles.yaml", roles);
    let pins = sandbox.write("pins.md", pins);
    sandbox
        .run(&["resolve", "--roles", &roles, "--defaults", &pins])
        .json()
}

#[test]
fn a_pin_that_weakens_a_rule_warns() {
    let r = pinned("", "work: codex/gpt-6.2-sol\n");
    warned(
        &r,
        "role \"reviewer\" is on codex, the same provider as role \"worker\"",
        PINNED,
    );
    let r = pinned("", "work: claudeAgent/claude-opus-5-6\n");
    warned(
        &r,
        "roles \"worker\" and \"lead\" use the same claudeAgent model (claude-opus-5-6)",
        PINNED,
    );
}

#[test]
fn a_pin_that_restores_a_rule_ends_the_warning() {
    let roles = "worker: { provider: openai, model: gpt-sol }\n";
    warned(&pinned(roles, ""), "role \"reviewer\" is on codex", CUSTOM);
    let warnings = joined(&pinned(roles, "work: claudeAgent/claude-sonnet-5-6\n")["warnings"]);
    assert!(!warnings.contains("same provider"), "{warnings}");
}

#[test]
fn a_pin_on_one_of_two_scenes_does_not_hide_the_other() {
    let roles = "options: { provider: anthropic, model: claude-sonnet }\n";
    let pin = "ask: codex/gpt-6.2-sol\n";
    let needle = "role \"options\" is on claudeAgent, the same provider as the lead";
    warned(&pinned(roles, pin), needle, CUSTOM);
    let both = pinned(roles, &format!("{pin}options: codex/gpt-6.2-sol\n"));
    let warnings = joined(&both["warnings"]);
    assert!(!warnings.contains(needle), "{warnings}");
}
