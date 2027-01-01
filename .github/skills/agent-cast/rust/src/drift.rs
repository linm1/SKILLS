//! What runs must be what the skill ships: a difference stops every dispatch.

use crate::install::{link_dirs, same_place};
use crate::Paths;
use std::fs;
use std::path::Path;

pub const WORKFLOWS: [&str; 3] = [
    "plan-build-review.ts",
    "harness-audit.ts",
    "cast-drift-watch.ts",
];

/// The source this program was built from. Files that may change without a new program
/// (casting.json, scenes, workflows) are left out on purpose.
const SOURCES: &[(&str, &str)] = &[
    ("Cargo.lock", include_str!("../Cargo.lock")),
    ("Cargo.toml", include_str!("../Cargo.toml")),
    ("src/casting.rs", include_str!("casting.rs")),
    ("src/catalog.rs", include_str!("catalog.rs")),
    ("src/drift.rs", include_str!("drift.rs")),
    ("src/fingerprint.rs", include_str!("fingerprint.rs")),
    ("src/install.rs", include_str!("install.rs")),
    ("src/main.rs", include_str!("main.rs")),
    ("src/model_id.rs", include_str!("model_id.rs")),
    ("src/models.rs", include_str!("models.rs")),
    ("src/next.rs", include_str!("next.rs")),
    ("src/resolve.rs", include_str!("resolve.rs")),
    ("src/role.rs", include_str!("role.rs")),
    ("src/roles_file.rs", include_str!("roles_file.rs")),
    ("src/start.rs", include_str!("start.rs")),
    ("src/validate.rs", include_str!("validate.rs")),
    ("src/warnings.rs", include_str!("warnings.rs")),
    ("src/workflows.rs", include_str!("workflows.rs")),
];

/// Line endings do not count.
pub fn same_text(a: &str, b: &str) -> bool {
    a.lines().eq(b.lines())
}

/// Nothing to compare with when the folder holds no source.
pub fn program(root: &Path) -> Option<String> {
    let rust = root.join("rust");
    if !rust.join("src").exists() {
        return None;
    }
    let (file, _) = SOURCES.iter().find(|(file, built_from)| {
        !fs::read_to_string(rust.join(file)).is_ok_and(|now| same_text(&now, built_from))
    })?;
    Some(format!(
        "the program was not built from the source next to it ({} differs): delete {} and run the install script in {}",
        rust.join(file).display(),
        root.join("bin").display(),
        root.display()
    ))
}

/// Only for the installed skill; a checkout is free to differ. A workflow that is not installed
/// cannot run, so only `validate` reports it.
pub fn installed(root: &Path, paths: &Paths) -> Vec<String> {
    let skill = paths.skill();
    if !same_place(root, &skill) {
        let copy = link_dirs(&paths.home)
            .iter()
            .any(|dir| same_place(root, &dir.join("agent-cast")));
        // Running install from the copy would put the copy over the installed skill.
        let from = if skill.exists() { &skill } else { root };
        return copy
            .then(|| {
                format!(
                    "{} is a separate copy, not a link to {}: run the install script in {}",
                    root.display(),
                    skill.display(),
                    from.display()
                )
            })
            .into_iter()
            .collect();
    }
    let mut found: Vec<String> = program(root).into_iter().collect();
    for name in WORKFLOWS {
        let (shipped, live) = (
            root.join("workflows").join(name),
            paths.workflows().join(name),
        );
        if !live.exists() {
            continue;
        }
        let same = matches!(
            (fs::read_to_string(&shipped), fs::read_to_string(&live)),
            (Ok(a), Ok(b)) if same_text(&a, &b)
        );
        if !same {
            found.push(format!(
                "{} is not the skill's version ({}): run `agent-cast install --update-workflows`; it keeps the old file in backups",
                live.display(),
                shipped.display()
            ));
        }
    }
    found
}

#[test]
fn every_source_file_is_compared() {
    let mut listed: Vec<String> = fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("src"))
        .unwrap()
        .map(|e| format!("src/{}", e.unwrap().file_name().to_string_lossy()))
        .collect();
    listed.extend(["Cargo.lock".into(), "Cargo.toml".into()]);
    listed.sort();
    let known: Vec<&str> = SOURCES.iter().map(|(file, _)| *file).collect();
    assert_eq!(listed, known);
}
