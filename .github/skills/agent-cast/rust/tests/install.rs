mod common;

use common::*;
use std::fs;
use std::path::{Path, PathBuf};

const WORKFLOW: &str = "// the skill's workflow\n";
const INSTALLED: &str = ".t3/workflows/plan-build-review.ts";

/// A sandbox whose home has a space and & in its path.
struct Home {
    sandbox: Sandbox,
    home: PathBuf,
}

impl Home {
    fn new() -> Self {
        let sandbox = Sandbox::new();
        let home = sandbox.path("home of A & B");
        fs::create_dir_all(&home).unwrap();
        sandbox.write("agent-cast/SKILL.md", "version 1");
        sandbox.write("agent-cast/rust/Cargo.toml", "kept");
        sandbox.write("agent-cast/rust/target/junk.bin", "left out");
        for name in ["plan-build-review", "harness-audit", "cast-drift-watch"] {
            sandbox.write(&format!("agent-cast/workflows/{name}.ts"), WORKFLOW);
        }
        fs::copy(
            bundle().join("roles.example.yaml"),
            sandbox.root().join("roles.example.yaml"),
        )
        .unwrap();
        Home { sandbox, home }
    }

    fn run(&self, exe: &Path) -> Out {
        output(
            self.sandbox
                .command(exe)
                .arg("install")
                .env("USERPROFILE", &self.home)
                .env("HOME", &self.home)
                .env_remove("T3CODE_HOME"),
        )
    }

    fn install(&self) -> Out {
        let out = self.run(&self.sandbox.exe());
        assert_eq!(out.code, 0, "{}\n{}", out.stdout, out.stderr);
        out
    }

    fn at(&self, rel: &str) -> PathBuf {
        self.home.join(rel)
    }

    fn read(&self, rel: &str) -> String {
        fs::read_to_string(self.at(rel)).unwrap()
    }

    fn put(&self, rel: &str, content: &str) {
        let file = self.at(rel);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, content).unwrap();
    }

    fn entries(&self, rel: &str) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.at(rel))
            .into_iter()
            .flatten()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }
}

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

#[test]
fn a_fresh_install_copies_links_and_creates_roles_yaml() {
    let home = Home::new();
    home.put(".agents/skills/tdd/SKILL.md", "tdd");
    let out = home.install();
    assert_eq!(home.read(".agents/skills/agent-cast/SKILL.md"), "version 1");
    assert!(home
        .at(".agents/skills/agent-cast/rust/Cargo.toml")
        .exists());
    assert!(!home.at(".agents/skills/agent-cast/rust/target").exists());
    assert_eq!(
        home.entries(".agents/skills"),
        ["agent-cast", "tdd"],
        "no temp folder left"
    );
    for dir in [".claude/skills", ".gemini/config/skills"] {
        for skill in ["agent-cast", "tdd"] {
            assert!(
                is_link(&home.at(&format!("{dir}/{skill}"))),
                "{dir}/{skill}"
            );
        }
        assert_eq!(
            home.read(&format!("{dir}/agent-cast/SKILL.md")),
            "version 1"
        );
        assert_eq!(home.read(&format!("{dir}/tdd/SKILL.md")), "tdd");
        assert!(
            !home.at(&format!("{dir}/pr")).exists(),
            "a skill without a source gets no link"
        );
    }
    assert_eq!(
        home.read(".config/agent-cast/roles.yaml"),
        fs::read_to_string(bundle().join("roles.example.yaml")).unwrap()
    );
    assert!(
        out.stderr.contains("no SKILL.md for skill \"pr\""),
        "{}",
        out.stderr
    );
}

#[test]
fn the_workflow_is_created_once_and_a_same_copy_is_silent() {
    let home = Home::new();
    let out = home.install();
    assert_eq!(home.read(INSTALLED), WORKFLOW);
    assert!(
        out.stdout.contains("plan-build-review.ts"),
        "{}",
        out.stdout
    );
    let again = home.install();
    assert_eq!(home.read(INSTALLED), WORKFLOW);
    assert!(
        !again.stdout.contains("plan-build-review.ts"),
        "{}",
        again.stdout
    );
}

#[test]
fn a_different_workflow_of_the_user_is_kept_and_named() {
    let home = Home::new();
    home.put(INSTALLED, "mine\r\n");
    let out = home.install();
    assert_eq!(home.read(INSTALLED), "mine\r\n");
    let line = out
        .stdout
        .lines()
        .find(|l| l.starts_with("kept") && l.contains("plan-build-review.ts"))
        .unwrap_or_else(|| panic!("not said: {}", out.stdout));
    let shipped = Path::new("agent-cast")
        .join("workflows")
        .join("plan-build-review.ts");
    assert!(line.contains(shipped.to_str().unwrap()), "{line}");
}

#[test]
fn a_changed_workflow_stops_resolve_until_it_is_updated() {
    let home = Home::new();
    home.install();
    let exe = home.at(".agents/skills/agent-cast/bin").join(EXE);
    let run = |args: &[&str]| {
        output(
            home.sandbox
                .command(&exe)
                .args(args)
                .env("USERPROFILE", &home.home)
                .env("HOME", &home.home)
                .env_remove("T3CODE_HOME"),
        )
    };
    let refused = |out: &Out, name: &str| {
        let json = out.json();
        out.code == 1
            && json["roles"] == serde_json::json!({})
            && json["errors"].to_string().contains(name)
            && json["errors"].to_string().contains("--update-workflows")
    };
    for name in [
        "plan-build-review.ts",
        "harness-audit.ts",
        "cast-drift-watch.ts",
    ] {
        let live = format!(".t3/workflows/{name}");
        assert!(!run(&["resolve"]).stdout.contains("--update-workflows"));
        // Only line endings differ: no drift.
        home.put(&live, &WORKFLOW.replace('\n', "\r\n"));
        assert!(!run(&["resolve"]).stdout.contains("--update-workflows"));
        home.put(&live, "mine\n");
        assert!(refused(&run(&["resolve"]), name), "{name}");
        let before = home.entries(".config/agent-cast/backups").len();
        assert_eq!(run(&["install"]).code, 0);
        assert_eq!(home.read(&live), "mine\n");
        assert_eq!(run(&["install", "--update-workflows"]).code, 0);
        assert_eq!(home.read(&live), WORKFLOW);
        let backups = home.entries(".config/agent-cast/backups");
        assert_eq!(backups.len(), before + 1, "{backups:?}");
        assert!(backups.iter().any(|b| {
            let kept = home.at(&format!(".config/agent-cast/backups/{b}/{name}"));
            fs::read_to_string(kept).is_ok_and(|text| text == "mine\n")
        }));
    }
    assert_eq!(home.entries(".t3/workflows").len(), 3, "no temp file left");
}

#[test]
fn a_separate_copy_of_the_skill_does_not_run() {
    let home = Home::new();
    home.install();
    let resolve = |exe: &Path| {
        output(
            home.sandbox
                .command(exe)
                .arg("resolve")
                .env("USERPROFILE", &home.home)
                .env("HOME", &home.home),
        )
    };
    let entry = home.at(".claude/skills/agent-cast");
    assert!(!resolve(&entry.join("bin").join(EXE))
        .stdout
        .contains("separate copy"));
    fs::rename(&entry, home.at("old link")).unwrap();
    fs::create_dir_all(entry.join("bin")).unwrap();
    for file in ["casting.json", "roles.example.yaml"] {
        fs::copy(home.sandbox.root().join(file), entry.join(file)).unwrap();
    }
    fs::copy(home.sandbox.exe(), entry.join("bin").join(EXE)).unwrap();
    let out = resolve(&entry.join("bin").join(EXE));
    assert_eq!(out.code, 1);
    assert_eq!(out.json()["roles"], serde_json::json!({}));
    assert!(out.stdout.contains("separate copy"), "{}", out.stdout);
}

#[test]
fn a_program_built_from_other_source_is_not_installed() {
    let home = Home::new();
    home.sandbox.write("agent-cast/rust/src/main.rs", "other");
    let out = home.run(&home.sandbox.exe());
    assert_eq!(out.code, 1);
    assert!(
        out.stderr.contains("not built from the source"),
        "{}",
        out.stderr
    );
    assert!(!home.at(".agents").exists());
}

#[test]
fn a_program_older_than_the_installed_source_stops_resolve() {
    let home = Home::new();
    home.install();
    home.put(".agents/skills/agent-cast/rust/src/main.rs", "newer");
    let out = output(
        home.sandbox
            .command(&home.at(".agents/skills/agent-cast/bin").join(EXE))
            .arg("resolve")
            .env("USERPROFILE", &home.home)
            .env("HOME", &home.home),
    );
    assert_eq!(out.code, 1);
    assert!(
        out.stdout.contains("not built from the source"),
        "{}",
        out.stdout
    );
}

#[test]
fn the_workflows_go_where_t3code_workflows_says() {
    let home = Home::new();
    let folder = home.sandbox.path("flows");
    let out = output(
        home.sandbox
            .command(&home.sandbox.exe())
            .arg("install")
            .env("USERPROFILE", &home.home)
            .env("HOME", &home.home)
            .env("T3CODE_WORKFLOWS", &folder),
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(fs::read_dir(folder).unwrap().count(), 3);
}

#[test]
fn the_workflow_goes_under_a_custom_t3code_home() {
    let home = Home::new();
    let t3 = home.sandbox.path("t3 elsewhere");
    let out = output(
        home.sandbox
            .command(&home.sandbox.exe())
            .arg("install")
            .env("USERPROFILE", &home.home)
            .env("HOME", &home.home)
            .env("T3CODE_HOME", &t3),
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        fs::read_to_string(t3.join("workflows").join("plan-build-review.ts")).unwrap(),
        WORKFLOW
    );
    assert!(!home.at(".t3").exists());
}

#[test]
fn a_workflow_that_cannot_be_written_fails_the_install() {
    let home = Home::new();
    home.put(".t3/workflows", "a file where the folder belongs");
    let out = home.run(&home.sandbox.exe());
    assert_eq!(out.code, 1);
    assert!(
        out.stderr.contains("plan-build-review.ts"),
        "{}",
        out.stderr
    );
}

#[test]
fn a_second_install_keeps_the_users_files_and_backs_up_the_old_version() {
    let home = Home::new();
    home.install();
    home.put(
        ".config/agent-cast/roles.yaml",
        "worker: { effort: low }\r\n",
    );
    home.put(".config/agent-cast/defaults.md", "work: codex/x\n");
    home.sandbox.write("agent-cast/SKILL.md", "version 2");
    home.install();
    assert_eq!(
        home.read(".config/agent-cast/roles.yaml"),
        "worker: { effort: low }\r\n"
    );
    assert_eq!(
        home.read(".config/agent-cast/defaults.md"),
        "work: codex/x\n"
    );
    assert_eq!(home.read(".claude/skills/agent-cast/SKILL.md"), "version 2");
    let backups = home.entries(".config/agent-cast/backups");
    assert_eq!(backups.len(), 1, "{backups:?}");
    assert!(backups[0].starts_with("install-"));
    assert_eq!(
        home.read(&format!(
            ".config/agent-cast/backups/{}/agent-cast/SKILL.md",
            backups[0]
        )),
        "version 1"
    );
    assert_eq!(
        home.entries(".claude"),
        ["skills"],
        "a correct link stays, nothing is moved aside"
    );
}

#[test]
fn running_the_installed_exe_only_relinks() {
    let home = Home::new();
    home.install();
    let installed = home.at(&format!(".agents/skills/agent-cast/bin/{EXE}"));
    fs::remove_dir(home.at(".claude/skills/agent-cast"))
        .or_else(|_| fs::remove_file(home.at(".claude/skills/agent-cast")))
        .unwrap();
    for exe in [
        installed,
        home.at(&format!(".gemini/config/skills/agent-cast/bin/{EXE}")),
    ] {
        let out = home.run(&exe);
        assert_eq!(out.code, 0, "{}", out.stderr);
    }
    assert!(is_link(&home.at(".claude/skills/agent-cast")));
    assert_eq!(home.read(".agents/skills/agent-cast/SKILL.md"), "version 1");
    assert!(home.entries(".config/agent-cast/backups").is_empty());
}

#[test]
fn only_agent_cast_itself_is_replaced_or_moved_aside() {
    let home = Home::new();
    home.put(".agents/skills/tdd/SKILL.md", "tdd");
    home.install();
    // A wrong link: it must be replaced without touching what it points to.
    let elsewhere = home.at("elsewhere");
    home.put("elsewhere/keep.txt", "mine");
    let wrong = home.at(".claude/skills/agent-cast");
    fs::remove_dir(&wrong)
        .or_else(|_| fs::remove_file(&wrong))
        .unwrap();
    link(&wrong, &elsewhere);
    // Two real folders in one skills folder.
    for skill in ["agent-cast", "tdd"] {
        let path = home.at(&format!(".gemini/config/skills/{skill}"));
        fs::remove_dir(&path)
            .or_else(|_| fs::remove_file(&path))
            .unwrap();
        home.put(&format!(".gemini/config/skills/{skill}/mine.txt"), skill);
    }
    home.install();
    assert_eq!(home.read("elsewhere/keep.txt"), "mine");
    assert_eq!(home.read(".claude/skills/agent-cast/SKILL.md"), "version 1");
    assert_eq!(
        home.read(".gemini/config/skills/agent-cast/SKILL.md"),
        "version 1"
    );
    assert_eq!(
        home.entries(".gemini/config/skills/tdd"),
        ["mine.txt"],
        "another skill's folder stays where it is"
    );
    let moved: Vec<String> = home
        .entries(".gemini/config")
        .into_iter()
        .filter(|n| n.starts_with("skills-agent-cast.bak."))
        .collect();
    assert_eq!(moved.len(), 1, "{moved:?}");
    assert_eq!(
        home.read(&format!(".gemini/config/{}/mine.txt", moved[0])),
        "agent-cast"
    );
}

#[test]
fn a_skills_folder_that_is_itself_a_link_is_left_alone() {
    let home = Home::new();
    fs::create_dir_all(home.at(".agents/skills")).unwrap();
    fs::create_dir_all(home.at(".claude")).unwrap();
    link(&home.at(".claude/skills"), &home.at(".agents/skills"));
    home.install();
    home.install();
    assert_eq!(home.read(".agents/skills/agent-cast/SKILL.md"), "version 1");
    assert_eq!(home.entries(".claude"), ["skills"]);
}

#[cfg(windows)]
#[test]
fn an_old_version_in_use_stops_the_install_cleanly() {
    use std::os::windows::fs::OpenOptionsExt;
    let home = Home::new();
    home.install();
    home.sandbox.write("agent-cast/SKILL.md", "version 2");
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(home.at(".agents/skills/agent-cast/SKILL.md"))
        .unwrap();
    let out = home.run(&home.sandbox.exe());
    drop(held);
    assert_eq!(out.code, 1);
    assert!(
        out.stderr.contains("cannot move the installed version"),
        "{}",
        out.stderr
    );
    assert_eq!(home.read(".agents/skills/agent-cast/SKILL.md"), "version 1");
    assert_eq!(
        home.entries(".agents/skills"),
        ["agent-cast"],
        "the temp folder is gone"
    );
    assert!(home.entries(".config/agent-cast/backups").is_empty());
}

#[test]
fn roles_yml_stops_the_install_before_anything_changes() {
    let home = Home::new();
    home.put(".config/agent-cast/roles.yml", "x");
    let out = home.run(&home.sandbox.exe());
    assert_eq!(out.code, 1);
    assert!(
        out.stderr.contains("rename it to roles.yaml"),
        "{}",
        out.stderr
    );
    assert!(!home.at(".agents").exists());
}

#[cfg(windows)]
#[test]
fn a_folder_in_use_keeps_its_place_when_linking_fails() {
    use std::os::windows::fs::OpenOptionsExt;
    let home = Home::new();
    home.put(".claude/skills/agent-cast/mine.txt", "mine");
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(home.at(".claude/skills/agent-cast/mine.txt"))
        .unwrap();
    let out = home.run(&home.sandbox.exe());
    drop(held);
    assert_eq!(out.code, 1);
    assert!(out.stderr.contains("cannot replace"), "{}", out.stderr);
    assert_eq!(home.read(".claude/skills/agent-cast/mine.txt"), "mine");
    assert_eq!(home.entries(".claude/skills"), ["agent-cast"]);
    assert_eq!(home.entries(".claude"), ["skills"]);
}
