//! The 14 cases of the old scripts/resolve-cast.test.mjs, driven through the exe.
mod common;

use common::*;
use serde_json::{json, Value};

/// Resolves one family for the worker role against a single list.
fn pick(family: &str, models: &[&str]) -> Value {
    let sandbox = Sandbox::new();
    sandbox.set_default("worker", &format!("provider: openai, model: {family}"));
    let caps = json!({"providers": [provider("codex", models, "reasoningEffort", &["high"])]});
    sandbox.resolve_caps(&caps, "")["roles"]["worker"].clone()
}

fn resolve(defaults: &str) -> Value {
    Sandbox::new().resolve_caps(&capabilities(), defaults)
}

#[test]
fn todays_lists_resolve_to_the_newest_model_of_each_family() {
    let r = resolve("");
    assert_eq!(r["errors"], json!([]));
    assert_eq!(r["ok"], json!(true));
    for (role, model) in [
        ("lead", "claude-opus-5-6"),
        ("worker", "claude-sonnet-5-6"),
        ("scout_claude", "claude-haiku-5-5"),
        ("planner", "gemini-4-neon"),
        ("scout_antigravity", "gemini-helium"),
        ("fact_check", "gpt-6.2-sol"),
        ("astra_deep", "gpt-6.3-astra"),
    ] {
        assert_eq!(r["roles"][role]["model"], model, "{role}");
    }
    assert_eq!(r["scenes"]["scout"][0]["model"], "claude-haiku-5-5");
    assert_eq!(r["scenes"]["scout"][1]["model"], "gemini-helium");
    assert_eq!(r["roles"]["lead"]["options"], json!({"effort": "high"}));
    assert!(r["roles"]["scout_antigravity"].get("options").is_none());
}

#[test]
fn version_numbers_compare_one_by_one_and_a_missing_number_is_lowest() {
    assert_eq!(
        pick(
            "claude-opus",
            &["claude-opus-5-9", "claude-opus-5-10", "claude-opus-5"]
        )["model"],
        "claude-opus-5-10"
    );
    assert_eq!(
        pick("gemini-helium", &["gemini-helium", "gemini-4-helium"])["model"],
        "gemini-4-helium"
    );
    assert_eq!(
        pick("gpt-sol", &["gpt-6.2-sol", "gpt-6.10-sol", "gpt-6-sol"])["model"],
        "gpt-6.10-sol"
    );
}

#[test]
fn same_version_undated_wins_then_newer_date_then_first_listed() {
    let newest = |models: &[&str]| pick("claude-opus", models)["model"].clone();
    assert_eq!(
        newest(&["claude-opus-5-6-20260101", "claude-opus-5-6"]),
        "claude-opus-5-6"
    );
    assert_eq!(
        newest(&["claude-opus-5-6-20260101", "claude-opus-5-6-2026-03-01"]),
        "claude-opus-5-6-2026-03-01"
    );
    assert_eq!(
        newest(&["claude-opus-5-6-20260301", "claude-opus-5-6-2026-03-01"]),
        "claude-opus-5-6-20260301"
    );
    assert_eq!(
        newest(&["claude-opus-5-7-20260101", "claude-opus-5-6"]),
        "claude-opus-5-7-20260101"
    );
}

#[test]
fn sub_brands_and_suffixes_are_not_in_the_family() {
    for (family, model) in [
        ("gemini-neon", "gemini-pro-orchestrator-neon"),
        ("gemini-helium", "gemini-4-hydrogen"),
        ("gpt-sol", "gpt-6.3-sol-mini"),
        ("claude-opus", "claude-opus-5-7-preview"),
    ] {
        let r = pick(family, &[model]);
        assert!(text(&r["error"]).contains(family), "{r}");
    }
}

#[test]
fn a_pin_wins_over_a_newer_family_member() {
    let r = resolve("work: claudeAgent/claude-opus-5-5");
    assert_eq!(r["scenes"]["work"]["model"], "claude-opus-5-5");
}

#[test]
fn an_unlisted_pin_fails_and_does_not_fall_back_to_the_family() {
    let r = resolve("work: claudeAgent/claude-opus-5-4");
    let error = text(&r["scenes"]["work"]["error"]);
    assert!(
        error.contains("claude-opus-5-4") && error.contains("claude-opus-5-6"),
        "{error}"
    );
    assert!(r["scenes"]["work"].get("model").is_none());
}

#[test]
fn a_missing_family_fails_and_takes_neither_an_older_pin_nor_another_family() {
    let mut caps = capabilities();
    caps["providers"][0] = provider(
        "claudeAgent",
        &["claude-sonnet-5-6", "claude-haiku-5-5"],
        "effort",
        &["high"],
    );
    let r = Sandbox::new().resolve_caps(&caps, "");
    assert_eq!(r["ok"], json!(false));
    let error = text(&r["roles"]["lead"]["error"]);
    assert!(error.contains("claude-opus"), "{error}");
    assert!(
        error.contains("claude-sonnet-5-6"),
        "lists what is available: {error}"
    );
    assert!(r["roles"]["lead"].get("model").is_none());
    assert_eq!(
        r["roles"]["worker"]["model"], "claude-sonnet-5-6",
        "others still resolve"
    );
    assert!(joined(&r["errors"]).contains("roles.lead"));
}

#[test]
fn a_hidden_model_is_excluded_from_the_live_catalog() {
    let sandbox = Sandbox::new();
    sandbox.standard_caches();
    sandbox.write(
        "home/.t3/userdata/settings.json",
        &json!({"providerModelPreferences": {"claudeAgent": {"hiddenModels": ["claude-opus-5-6"]}}}).to_string(),
    );
    let r = sandbox.run(&["resolve"]).json();
    assert_eq!(r["errors"], json!([]));
    assert_eq!(
        r["roles"]["lead"],
        json!({"providerInstanceId": "claudeAgent", "model": "claude-opus-5-5", "options": {"effort": "high"}})
    );
}

#[test]
fn a_defaults_pin_applies_to_its_scene_only() {
    let r = resolve("review: codex/gpt-6.2-astra claudeAgent\n");
    assert_eq!(r["errors"], json!([]));
    assert_eq!(r["scenes"]["review"]["model"], "gpt-6.2-astra");
    assert_eq!(
        r["scenes"]["review"]["options"],
        json!({"reasoningEffort": "high"})
    );
    assert_eq!(r["scenes"]["check"]["model"], "gpt-6.2-sol");
    assert_eq!(r["roles"]["reviewer"]["model"], "gpt-6.2-sol");
}

#[test]
fn a_pin_on_another_provider_uses_that_providers_effort_option_or_leaves_it_out() {
    let r = resolve(
        "review: antigravity/gemini-4-carbon\ncheck: antigravity/gemini-pro-orchestrator\nscout: codex/gpt-6-luna",
    );
    assert_eq!(
        r["scenes"]["review"],
        json!({"providerInstanceId": "antigravity", "model": "gemini-4-carbon", "options": {"thought_level": "high"}})
    );
    assert_eq!(
        r["scenes"]["check"],
        json!({"providerInstanceId": "antigravity", "model": "gemini-pro-orchestrator"})
    );
    assert!(
        joined(&r["errors"]).contains("scout"),
        "no codex parallel target to replace"
    );
}

#[test]
fn a_scout_pin_replaces_the_parallel_target_of_the_same_provider() {
    let r = resolve("scout: claudeAgent/claude-haiku-5-5");
    assert_eq!(r["errors"], json!([]));
    assert_eq!(r["scenes"]["scout"].as_array().unwrap().len(), 2);
    assert_eq!(r["scenes"]["scout"][0]["model"], "claude-haiku-5-5");
}

#[test]
fn a_scout_pin_on_a_provider_without_a_target_fails_instead_of_running_the_defaults() {
    let r = resolve("scout: codex/gpt-6-luna");
    assert_eq!(r["ok"], json!(false));
    for target in r["scenes"]["scout"].as_array().unwrap() {
        assert!(
            text(&target["error"]).contains("matches no parallel target"),
            "{target}"
        );
    }
}

#[test]
fn a_pin_that_breaks_g1_fails() {
    let r = resolve("review: claudeAgent/claude-opus-5-5");
    assert_eq!(r["ok"], json!(false));
    let error = text(&r["scenes"]["review"]["error"]);
    assert!(error.contains("G1") && error.contains("agree"), "{error}");
    assert_eq!(r["scenes"]["work"]["model"], "claude-sonnet-5-6");
}

#[test]
fn an_unsupported_option_value_fails() {
    let sandbox = Sandbox::new();
    sandbox.set_default(
        "lead",
        "provider: anthropic, model: claude-opus, effort: turbo",
    );
    let r = sandbox.resolve_caps(&capabilities(), "");
    assert_eq!(r["ok"], json!(false));
    assert!(text(&r["roles"]["lead"]["error"]).contains("turbo"));
}
