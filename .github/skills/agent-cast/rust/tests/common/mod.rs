//! Each test gets a throwaway skill root (the exe, casting.json and the default cast) and home folder.
#![allow(dead_code)]

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

pub const EXE: &str = if cfg!(windows) {
    "agent-cast.exe"
} else {
    "agent-cast"
};

pub fn bundle() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(label: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let nanos = std::time::SystemTime::UNIX_EPOCH
            .elapsed()
            .unwrap()
            .subsec_nanos();
        let name = format!(
            "acast-{label}-{}-{}-{nanos}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        );
        let dir = std::env::temp_dir().join(name);
        fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A model slug and, if it has one, its option id and values.
pub type Listed<'a> = (&'a str, Option<(&'a str, &'a [&'a str])>);

pub struct Out {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Out {
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.stdout)
            .unwrap_or_else(|e| panic!("not JSON ({e}): {}\n{}", self.stdout, self.stderr))
    }
}

pub fn output(command: &mut Command) -> Out {
    let out = command.output().expect("command starts");
    Out {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

pub struct Sandbox {
    pub dir: TempDir,
}

impl Sandbox {
    pub fn new() -> Self {
        let dir = TempDir::new("box");
        let sandbox = Sandbox { dir };
        fs::create_dir_all(sandbox.root().join("bin")).unwrap();
        fs::create_dir_all(sandbox.home()).unwrap();
        // A just-written exe can be "Text file busy" while other test threads fork; a link is not written.
        let built = env!("CARGO_BIN_EXE_agent-cast");
        if !(cfg!(unix) && fs::hard_link(built, sandbox.exe()).is_ok()) {
            fs::copy(built, sandbox.exe()).unwrap();
        }
        for file in ["casting.json", "roles.example.yaml"] {
            fs::copy(bundle().join(file), sandbox.root().join(file)).unwrap();
        }
        sandbox
    }

    pub fn path(&self, rel: &str) -> PathBuf {
        self.dir.0.join(rel)
    }

    pub fn root(&self) -> PathBuf {
        self.path("agent-cast")
    }

    pub fn exe(&self) -> PathBuf {
        self.root().join("bin").join(EXE)
    }

    pub fn home(&self) -> PathBuf {
        self.path("home")
    }

    pub fn write(&self, rel: &str, content: &str) -> String {
        let file = self.path(rel);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, content).unwrap();
        file.to_string_lossy().into_owned()
    }

    pub fn casting(&self) -> Value {
        serde_json::from_str(&fs::read_to_string(self.root().join("casting.json")).unwrap())
            .unwrap()
    }

    pub fn set_casting(&self, casting: &Value) {
        self.write("agent-cast/casting.json", &casting.to_string());
    }

    /// Replaces one line of the sandbox's roles.example.yaml.
    pub fn set_default(&self, role: &str, fields: &str) {
        let file = self.root().join("roles.example.yaml");
        let text = fs::read_to_string(&file).unwrap();
        let start = format!("{role}:");
        assert!(text.lines().any(|l| l.starts_with(&start)), "no {role}");
        let lines: Vec<String> = text
            .lines()
            .map(|l| match l.starts_with(&start) {
                true => format!("{role}: {{ {fields} }}"),
                false => l.to_string(),
            })
            .collect();
        fs::write(&file, lines.join("\n")).unwrap();
    }

    pub fn command(&self, exe: &Path) -> Command {
        let mut command = Command::new(exe);
        command
            .env("USERPROFILE", self.home())
            .env("HOME", self.home())
            .env("T3CODE_HOME", self.home().join(".t3"))
            .env_remove("T3CODE_WORKFLOWS")
            .env_remove("T3CODE_CLI_PATH");
        command
    }

    pub fn run(&self, args: &[&str]) -> Out {
        output(self.command(&self.exe()).args(args))
    }

    /// `resolve` with a capabilities file and optional defaults.md text.
    pub fn resolve_caps(&self, caps: &Value, defaults: &str) -> Value {
        let caps = self.write("caps.json", &caps.to_string());
        let defaults = self.write("defaults.md", defaults);
        let out = self.run(&["resolve", "--capabilities", &caps, "--defaults", &defaults]);
        let json = out.json();
        assert_eq!(
            out.code,
            i32::from(json["ok"] != json!(true)),
            "{}",
            out.stderr
        );
        json
    }

    /// Writes one provider cache the way T3 does.
    pub fn cache(&self, id: &str, name: &str, models: &[Listed]) {
        let models: Vec<Value> = models
            .iter()
            .map(|(slug, option)| {
                let descriptors: Vec<Value> = option
                    .iter()
                    .map(|(oid, values)| {
                        let options: Vec<Value> = values.iter().map(|v| json!({"id": v})).collect();
                        json!({"id": oid, "type": "select", "options": options})
                    })
                    .collect();
                json!({"slug": slug, "capabilities": {"optionDescriptors": descriptors}})
            })
            .collect();
        let cache = json!({"instanceId": id, "displayName": name, "enabled": true, "status": "ready", "models": models});
        self.write(&format!("home/.t3/caches/{id}.json"), &cache.to_string());
    }

    /// The three providers of today's cast, as T3 caches.
    pub fn standard_caches(&self) {
        for (id, name, models, option, values) in standard() {
            let listed: Vec<Listed> = models
                .iter()
                .map(|m| {
                    (
                        *m,
                        (!m.contains("orchestrator")).then_some((option, values)),
                    )
                })
                .collect();
            self.cache(id, name, &listed);
        }
    }

    pub fn roles(&self, yaml: &str) -> (Out, Value) {
        let roles = self.write("roles.yaml", yaml);
        let out = self.run(&["resolve", "--roles", &roles]);
        let json = out.json();
        (out, json)
    }
}

pub const CLAUDE_IDS: &[&str] = &[
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-fable-5-2",
    "claude-haiku-5-5",
];

type Standard = (
    &'static str,
    &'static str,
    &'static [&'static str],
    &'static str,
    &'static [&'static str],
);

pub fn standard() -> [Standard; 3] {
    [
        (
            "claudeAgent",
            "Claude",
            CLAUDE_IDS,
            "effort",
            &["low", "medium", "high", "xhigh", "max"],
        ),
        (
            "codex",
            "Codex",
            &[
                "gpt-6.3-astra",
                "gpt-6.2-astra",
                "gpt-6.2-sol",
                "gpt-6-luna",
            ],
            "reasoningEffort",
            &["low", "medium", "high", "xhigh", "max"],
        ),
        (
            "antigravity",
            "Antigravity",
            &[
                "gemini-4-neon",
                "gemini-4-carbon",
                "gemini-helium",
                "gemini-4-hydrogen",
                "gemini-pro-orchestrator-neon",
                "gemini-pro-orchestrator",
                "claude-opus-5-5",
                "claude-sonnet-5-5",
            ],
            "thought_level",
            &["low", "medium", "high"],
        ),
    ]
}

pub fn provider(id: &str, ids: &[&str], option: &str, values: &[&str]) -> Value {
    let models: Vec<Value> = ids
        .iter()
        .map(|m| {
            let options = if m.contains("orchestrator") {
                json!([])
            } else {
                json!([{"id": option, "values": values}])
            };
            json!({"id": m, "options": options})
        })
        .collect();
    json!({"providerInstanceId": id, "canRunChildTask": true, "models": models})
}

pub fn capabilities() -> Value {
    let providers: Vec<Value> = standard()
        .iter()
        .map(|(id, _, models, option, values)| provider(id, models, option, values))
        .collect();
    json!({ "providers": providers })
}

pub fn text(value: &Value) -> &str {
    value
        .as_str()
        .unwrap_or_else(|| panic!("not a string: {value}"))
}

pub fn joined(list: &Value) -> String {
    list.as_array()
        .unwrap()
        .iter()
        .map(text)
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(windows)]
pub fn link(at: &Path, target: &Path) {
    use std::os::windows::process::CommandExt;
    let out = output(std::process::Command::new("cmd").raw_arg(format!(
        "/d /c mklink /J \"{}\" \"{}\"",
        at.display(),
        target.display()
    )));
    assert_eq!(out.code, 0, "{}", out.stderr);
}

#[cfg(not(windows))]
pub fn link(at: &Path, target: &Path) {
    std::os::unix::fs::symlink(target, at).unwrap();
}
