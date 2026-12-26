//! validate: a clean bundle passes, and each kind of planted fault is caught.
mod common;

use common::*;
use serde_json::{json, Value};
use std::fs;

/// A bundle whose scene files are generated from casting.json, plus today's workflow files and skills.
fn clean() -> Sandbox {
    let sandbox = Sandbox::new();
    sandbox.standard_caches();
    let casting = sandbox.casting();
    sandbox.write("agent-cast/SKILL.md", "---\nname: agent-cast\n---\n");
    sandbox.write("agent-cast/scripts/ro-fingerprint.sh", "#!/bin/sh\n");
    sandbox.write("agent-cast/rust/target/model.json", "claude-opus-9-9");
    sandbox.write("agent-cast/rust/tests/fixture.json", "claude-opus-9-9");
    let words = |v: &Value, sep: &str| {
        v.as_array()
            .into_iter()
            .flatten()
            .map(text)
            .collect::<Vec<_>>()
            .join(sep)
    };
    let mut skills: Vec<String> = Vec::new();
    for (name, scene) in casting["scenes"].as_object().unwrap() {
        let target = match &scene["parallelTargetRoles"] {
            Value::Null => text(&scene["targetRole"]).to_string(),
            roles => words(roles, ", "),
        };
        let front = format!(
            "---\r\nrole: {}\r\naccess: {}\r\nexec: {}\r\nisolation: {}\r\nindependence: {}\r\ntarget_role: {target}\r\nskills_core: {}\r\nskills_conditional: {}\r\n---\r\n",
            text(&scene["role"]),
            text(&scene["access"]),
            scene["exec"],
            text(&scene["isolation"]),
            text(&scene["independence"]),
            words(&scene["skillsCore"], ", "),
            words(&scene["skillsConditional"], ", "),
        );
        sandbox.write(&format!("agent-cast/scenes/{name}.md"), &front);
        for key in ["skillsCore", "skillsConditional"] {
            skills.extend(
                scene[key]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|s| text(s).to_string()),
            );
        }
    }
    for skill in &skills {
        for dir in [".agents/skills", ".claude/skills", ".gemini/config/skills"] {
            sandbox.write(
                &format!("home/{dir}/{skill}/SKILL.md"),
                "---\nname: x\n---\n",
            );
        }
    }
    let own = "---\nname: x\n---\n";
    sandbox.write("home/.agents/skills/agent-cast/SKILL.md", own);
    for dir in [".claude/skills", ".gemini/config/skills"] {
        link(
            &sandbox.path(&format!("home/{dir}/agent-cast")),
            &sandbox.path("home/.agents/skills/agent-cast"),
        );
    }
    for name in [
        "plan-build-review.ts",
        "harness-audit.ts",
        "cast-drift-watch.ts",
    ] {
        let source = fs::read_to_string(bundle().join("workflows").join(name)).unwrap();
        sandbox.write(&format!("home/.t3/workflows/{name}"), &source);
    }
    sandbox
}

fn validate(sandbox: &Sandbox, extra: &[&str]) -> (i32, Value) {
    let mut args = vec!["validate"];
    args.extend(extra);
    let out = sandbox.run(&args);
    (out.code, out.json())
}

fn caught(sandbox: &Sandbox, needle: &str) {
    let (code, r) = validate(sandbox, &[]);
    assert_eq!(code, 1, "{needle}: {r}");
    assert!(
        joined(&r["errors"]).contains(needle),
        "missing {needle:?} in {:#}",
        r["errors"]
    );
}

fn edit(sandbox: &Sandbox, rel: &str, from: &str, to: &str) {
    let content = fs::read_to_string(sandbox.path(rel)).unwrap();
    assert!(content.contains(from), "{rel} has no {from:?}");
    sandbox.write(rel, &content.replacen(from, to, 1));
}

#[test]
fn a_clean_bundle_passes() {
    let sandbox = clean();
    let (code, r) = validate(&sandbox, &[]);
    assert_eq!(
        (code, &r["errors"], &r["warnings"]),
        (0, &json!([]), &json!([]))
    );
    assert_eq!(r["ok"], json!(true));
    assert_eq!(r["scenesChecked"], 7);
    assert_eq!(r["workflowsChecked"], 3);
    assert_eq!(r["capabilityTargetsChecked"], 10);
    assert_eq!(r["referencedSkillsCount"], 20);
    assert_eq!(r["roFingerprintLines"], 1);
    assert_eq!(r["pyFiles"], 0);
    assert_eq!(
        r["resolved"]["second_reviewer"],
        "antigravity/gemini-4-neon"
    );
}

#[test]
fn bundle_hygiene_faults() {
    let faults: [(&str, &str, &str); 8] = [
        ("agent-cast/tool.py", "x", "Python files forbidden"),
        (
            "agent-cast/notes.md",
            "\u{4e2d}",
            "CJK character found in notes.md",
        ),
        (
            "agent-cast/notes.md",
            "use Claude-Opus-4-1",
            "Versioned model id found in notes.md: \"Claude-Opus-4\"",
        ),
        (
            "agent-cast/notes.json",
            "gpt-6.2-sol",
            "notes.json: \"gpt-6\"",
        ),
        (
            "agent-cast/notes.md",
            "use gpt-sol",
            "notes.md names a model: \"gpt-sol\"",
        ),
        (
            "agent-cast/notes.json",
            "gemini-helium",
            "notes.json names a model: \"gemini-helium\"",
        ),
        (
            "agent-cast/scripts/ro-fingerprint.sh",
            &"#\n".repeat(100),
            "must be < 100",
        ),
        (
            "agent-cast/scenes/plan.md",
            "no front matter",
            "Missing front matter in scenes/plan.md",
        ),
    ];
    for (file, content, needle) in faults {
        let sandbox = clean();
        sandbox.write(file, content);
        caught(&sandbox, needle);
    }
    let sandbox = clean();
    sandbox.set_default("planner", "provider: google, model: gemini-4-neon");
    caught(&sandbox, "roles.example.yaml: \"gemini-4\"");
}

#[test]
fn binary_files_are_not_read_as_text() {
    let sandbox = clean();
    fs::write(sandbox.root().join("blob.md"), b"\0gpt-6").unwrap();
    assert_eq!(validate(&sandbox, &[]).0, 0);
}

#[test]
fn scene_and_manifest_faults() {
    for (from, to, needle) in [
        ("access: read", "access: write", "scenes/review.md access"),
        (
            "target_role: reviewer",
            "target_role: worker",
            "scenes/review.md target_role",
        ),
        ("exec: false", "exec: true", "scenes/review.md exec"),
        (
            "exec: false",
            "exec: false\r\neffort: high",
            "scene \"review\" sets \"effort\"",
        ),
        (
            "skills_core: code-review",
            "skills_core: tdd",
            "scenes/review.md skills_core",
        ),
    ] {
        let sandbox = clean();
        edit(&sandbox, "agent-cast/scenes/review.md", from, to);
        caught(&sandbox, needle);
    }
    let sandbox = clean();
    edit(
        &sandbox,
        "agent-cast/scenes/scout.md",
        "scout_claude",
        "lead",
    );
    caught(&sandbox, "scenes/scout.md target_role");
    let sandbox = clean();
    fs::remove_file(sandbox.root().join("scenes/work.md")).unwrap();
    caught(&sandbox, "Missing scene file: scenes/work.md");
    let sandbox = clean();
    let mut casting = sandbox.casting();
    casting["scenes"]["ask"]["targetRole"] = json!("nobody");
    sandbox.set_casting(&casting);
    caught(&sandbox, "names unknown role \"nobody\"");
    casting["scenes"]["ask"]["effort"] = json!("high");
    sandbox.set_casting(&casting);
    caught(&sandbox, "scene \"ask\" sets \"effort\"");
    casting["scenes"].as_object_mut().unwrap().remove("ask");
    sandbox.set_casting(&casting);
    caught(&sandbox, "casting.json missing scene \"ask\"");
}

#[test]
fn workflow_faults() {
    let main = "home/.t3/workflows/plan-build-review.ts";
    for (from, to, needle) in [
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "import { Effect } from \"effect/Effect\";",
            "must not import from 'effect'",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "import { Effect } from\n  \"effect\";",
            "must not import from 'effect'",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "import { Effect } from\n  /* why */ \"effect\";",
            "must not import from 'effect'",
        ),
        (
            "export default definePlanBuildReviewV6(7, [\"sol\", \"neon\"]);",
            "/*\nexport default definePlanBuildReviewV6(7, [\"sol\", \"neon\"]);\n*/",
            "missing registered version 7",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "export const enum Mode { A }",
            "non-erasable 'enum'",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "namespace Old {}",
            "non-erasable 'namespace'",
        ),
        (
            "export default definePlanBuildReviewV6(7, ",
            "// export default definePlanBuildReviewV6(7, ",
            "missing registered version 7",
        ),
        (
            "export default definePlanBuildReviewV6(7",
            "export default definePlanBuildReviewV6(8",
            "missing registered version 7",
        ),
        (
            "export default definePlanBuildReviewV6(7, ",
            "definePlanBuildReviewV6(8, [\"sol\"]);\nexport default definePlanBuildReviewV6(7, ",
            "default export must be version 8",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "const LEAD = \"claude-opus-5-5\";",
            "plan-build-review.ts names a model: \"claude-opus-5\"",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "const CHECKER = \"gpt-6.2-sol\";",
            "plan-build-review.ts names a model: \"gpt-6\"",
        ),
        (
            "const MAX_ATTACHED_SKILLS_V5 = 4;",
            "const SCOUT = \"gemini-helium\";",
            "plan-build-review.ts names a model: \"gemini-helium\"",
        ),
        (
            "core: [\"tdd\", \"code-mode\"]",
            "core: [\"tdd\"]",
            "SKILL_ROUTING_V5.work.core differs",
        ),
        (
            "\"claude session\", ",
            "",
            "SKILL_TRIGGERS_V5[\"claude-session-manager\"] differs",
        ),
    ] {
        let sandbox = clean();
        edit(&sandbox, main, from, to);
        caught(&sandbox, needle);
    }
    for (file, from, to, needle) in [
        (
            "harness-audit.ts",
            "version: 3,",
            "version: 9,",
            "harness-audit.ts missing registered version 3",
        ),
        (
            "cast-drift-watch.ts",
            "version: 2,",
            "version: 3,",
            "cast-drift-watch.ts missing registered version 2",
        ),
    ] {
        let sandbox = clean();
        edit(&sandbox, &format!("home/.t3/workflows/{file}"), from, to);
        caught(&sandbox, needle);
    }
    let sandbox = clean();
    fs::remove_file(sandbox.path(main)).unwrap();
    caught(&sandbox, "Missing workflow file");
    let elsewhere = sandbox.path("gone.ts");
    let (_, r) = validate(&sandbox, &["--workflow", elsewhere.to_str().unwrap()]);
    assert_eq!(r["workflowsChecked"], 2);
}

#[test]
fn a_candidate_workflow_elsewhere_is_checked_with_the_installed_timers() {
    let sandbox = clean();
    let source = fs::read_to_string(bundle().join("workflows/plan-build-review.ts")).unwrap();
    let candidate = sandbox.write("candidate/plan-build-review.ts", &source);
    let (code, r) = validate(&sandbox, &["--workflow", &candidate]);
    assert_eq!(code, 0, "{r}");
    assert_eq!(r["workflowsChecked"], 3);
}

/// cast-drift-watch.ts finds these errors by their text and does not offer a repair for them.
#[test]
fn the_drift_watch_knows_the_errors_that_install_cannot_repair() {
    let watch = fs::read_to_string(bundle().join("workflows/cast-drift-watch.ts")).unwrap();
    let sandbox = clean();
    fs::remove_dir_all(sandbox.path("home/.t3/caches")).unwrap();
    // As installed: every line of roles.yaml names a family, which needs T3's list.
    let cast = fs::read_to_string(bundle().join("roles.example.yaml")).unwrap();
    sandbox.write("home/.config/agent-cast/roles.yaml", &cast);
    let (_, r) = validate(&sandbox, &[]);
    let errors: Vec<&str> = r["errors"].as_array().unwrap().iter().map(text).collect();
    let by_hand = ["No local T3 model list found", "roles.yaml line "];
    assert!(errors[0].starts_with(by_hand[0]), "{r}");
    assert!(errors.len() > 1, "{r}");
    for error in errors {
        assert!(by_hand.iter().any(|b| error.starts_with(b)), "{error}");
    }
    for start in by_hand {
        assert!(
            watch.contains(&format!("startsWith(\"{start}\")")),
            "{start}"
        );
    }

    let sandbox = clean();
    let installed = sandbox.path("home/.agents/skills/agent-cast");
    fs::create_dir_all(installed.join("rust/src")).unwrap();
    let old_program = "was not built from the source";
    for file in ["casting.json", "roles.example.yaml"] {
        fs::copy(sandbox.root().join(file), installed.join(file)).unwrap();
    }
    let (_, r) = validate(&sandbox, &["--root", installed.to_str().unwrap()]);
    assert!(joined(&r["errors"]).contains(old_program), "{r}");
    assert!(watch.contains(&format!("includes(\"{old_program}\")")));
}

#[test]
fn every_shipped_workflow_must_be_installed() {
    for file in ["harness-audit.ts", "cast-drift-watch.ts"] {
        let sandbox = clean();
        fs::remove_file(sandbox.path("home/.t3/workflows").join(file)).unwrap();
        caught(&sandbox, "Missing workflow file");
    }
}

#[test]
fn a_copy_that_differs_from_the_skill_it_should_link_to() {
    let sandbox = clean();
    sandbox.write("home/.claude/skills/tdd/SKILL.md", "---\nname: old\n---\n");
    let (code, r) = validate(&sandbox, &[]);
    assert_eq!(code, 0, "{r}");
    assert!(joined(&r["warnings"]).contains("different copy"), "{r}");
    // resolve refuses to run from any copy, so one with the same text is a fault too.
    let copy = "home/.gemini/config/skills/agent-cast";
    fs::remove_dir_all(sandbox.path(copy)).unwrap();
    let own = sandbox.path("home/.agents/skills/agent-cast/SKILL.md");
    let own = fs::read_to_string(own).unwrap();
    sandbox.write(&format!("{copy}/SKILL.md"), &own);
    caught(
        &sandbox,
        "agent-cast in .gemini/config/skills is a separate copy",
    );
}

#[test]
fn a_workflow_that_cannot_be_read_is_an_error() {
    for file in ["harness-audit.ts", "cast-drift-watch.ts"] {
        let sandbox = clean();
        let path = sandbox.path("home/.t3/workflows").join(file);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        caught(&sandbox, "cannot read workflow file");
    }
}

#[test]
fn only_the_upstream_licence_may_hold_cjk() {
    let sandbox = clean();
    sandbox.write("agent-cast/upstream/LICENSE", "Copyright (c) \u{4e2d}\n");
    let (code, r) = validate(&sandbox, &[]);
    assert_eq!(code, 0, "{r}");
    sandbox.write("agent-cast/upstream/NOTICE", "\u{4e2d}");
    caught(&sandbox, "CJK character found in upstream/NOTICE");
}

#[test]
fn a_newer_workflow_version_needs_no_new_exe() {
    let sandbox = clean();
    edit(
        &sandbox,
        "home/.t3/workflows/plan-build-review.ts",
        "export default definePlanBuildReviewV6(7, [\"sol\", \"neon\"]);",
        "definePlanBuildReviewV6(7, [\"sol\", \"neon\"]);\nexport default definePlanBuildReviewV6(8, [\"sol\", \"neon\"]);",
    );
    let (code, r) = validate(&sandbox, &[]);
    assert_eq!(code, 0, "{r}");
}

#[test]
fn skill_and_link_faults() {
    let sandbox = clean();
    fs::remove_dir_all(sandbox.path("home/.agents/skills/tdd")).unwrap();
    caught(&sandbox, "Missing skill source");
    let sandbox = clean();
    sandbox.write(
        "home/.agents/skills/tdd/SKILL.md",
        "---\ndisable-model-invocation: true\n---\n",
    );
    caught(&sandbox, "disable-model-invocation");
    let sandbox = clean();
    fs::remove_dir_all(sandbox.path("home/.claude/skills/tdd")).unwrap();
    caught(
        &sandbox,
        "Skill \"tdd\" missing or broken in .claude/skills",
    );
    let sandbox = clean();
    fs::remove_dir_all(sandbox.path("home/.gemini/config/skills/agent-cast")).unwrap();
    caught(&sandbox, "agent-cast missing in .gemini/config/skills");
}

#[test]
fn model_faults_show_the_line_to_edit() {
    let sandbox = clean();
    sandbox.write(
        "home/.config/agent-cast/roles.yaml",
        "\nworker: { model: claude-sonnet-4-0 }\n",
    );
    caught(
        &sandbox,
        "roles.yaml line 2: role \"worker\": model \"claude-sonnet-4-0\" is not listed",
    );

    // A capabilities file decides the default roles, but not the customised ones.
    let mut caps = capabilities();
    caps["providers"][1]["models"] = json!([]);
    let caps = sandbox.write("caps.json", &caps.to_string());
    sandbox.write(
        "home/.config/agent-cast/roles.yaml",
        "worker: { model: claude-sonnet-5-5 }\n",
    );
    let (_, r) = validate(&sandbox, &["--capabilities", &caps]);
    assert_eq!(r["resolved"]["reviewer"], "unresolved", "{r}");
    assert_eq!(
        r["resolved"]["worker"], "claudeAgent/claude-sonnet-5-5",
        "{r}"
    );

    let (code, r) = validate(&sandbox, &["--capabilities", "nowhere.json"]);
    assert_eq!(code, 1);
    assert!(
        joined(&r["errors"]).contains("Capabilities file not found"),
        "{r}"
    );

    fs::remove_dir_all(sandbox.path("home/.t3/caches")).unwrap();
    fs::remove_file(sandbox.path("home/.config/agent-cast/roles.yaml")).unwrap();
    caught(&sandbox, "No local T3 model list found");
    let (_, r) = validate(&sandbox, &[]);
    assert_eq!(r["capabilityTargetsChecked"], 0);
}

#[test]
fn without_t3s_list_the_users_own_lines_are_still_checked() {
    let sandbox = clean();
    fs::remove_dir_all(sandbox.path("home/.t3/caches")).unwrap();
    caught(&sandbox, "No local T3 model list found");
    sandbox.write(
        "home/.config/agent-cast/roles.yaml",
        "reviewer: { model: gpt-sol }\n",
    );
    caught(&sandbox, "roles.yaml line 1: role \"reviewer\"");
}

#[test]
fn ordinary_text_and_code_after_a_comment_are_no_faults() {
    let main = "home/.t3/workflows/plan-build-review.ts";
    let sandbox = clean();
    edit(
        &sandbox,
        main,
        "const MAX_ATTACHED_SKILLS_V5 = 4;",
        "const MAX_ATTACHED_SKILLS_V5 = 4;\nconst brief = 'Avoid imports from \"effect\".';",
    );
    edit(
        &sandbox,
        main,
        "export default definePlanBuildReviewV6(7, [",
        "/* old\n*/ export default definePlanBuildReviewV6(7, [",
    );
    let (code, r) = validate(&sandbox, &[]);
    assert_eq!(code, 0, "{r}");
}
