//! Copies the skill to ~/.agents/skills and links it (and every routed skill) for the other apps.

use crate::casting::Casting;
use crate::drift;
use crate::resolve::present;
use crate::Paths;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const NAME: &str = "agent-cast";

/// Where the other apps look; agents under ~/.agents/skills are read from there directly.
pub fn link_dirs(home: &Path) -> [PathBuf; 2] {
    [
        home.join(".claude").join("skills"),
        home.join(".gemini").join("config").join("skills"),
    ]
}

/// Only for comparing: the canonical form is not usable with `cmd`.
pub fn same_place(a: &Path, b: &Path) -> bool {
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

fn copy_tree(from: &Path, to: &Path, skip: &Path) -> io::Result<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let source = entry.path();
        if source == skip {
            continue;
        }
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_tree(&source, &target, skip)?;
        } else {
            fs::copy(&source, &target)?;
        }
    }
    Ok(())
}

fn backup_folder(backups: &Path) -> Result<PathBuf, String> {
    let seconds = std::time::SystemTime::UNIX_EPOCH
        .elapsed()
        .map_or(0, |d| d.as_secs());
    let mut folder = backups.join(format!("install-{seconds}"));
    let fail = |folder: &Path, e: io::Error| format!("cannot create {}: {e}", folder.display());
    fs::create_dir_all(backups).map_err(|e| fail(backups, e))?;
    let mut again = 1;
    // Creating decides, not a look beforehand: another install may run at the same moment.
    while let Err(e) = fs::create_dir(&folder) {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(fail(&folder, e));
        }
        again += 1;
        folder = backups.join(format!("install-{seconds}-{again}"));
    }
    Ok(folder)
}

/// Swaps the new copy in; the old version is kept under `backups`.
fn replace(source: &Path, target: &Path, backups: &Path) -> Result<Vec<String>, String> {
    let fresh = target.with_file_name(format!("{NAME}.new-{}", std::process::id()));
    let discard = |message: String| {
        let _ = fs::remove_dir_all(&fresh);
        message
    };
    copy_tree(source, &fresh, &source.join("rust").join("target")).map_err(|e| {
        discard(format!(
            "cannot copy {} to {}: {e}",
            source.display(),
            fresh.display()
        ))
    })?;
    let mut done = Vec::new();
    let mut old = None;
    if fs::symlink_metadata(target).is_ok() {
        let folder = backup_folder(backups).map_err(discard)?;
        let kept = folder.join(NAME);
        fs::rename(target, &kept).map_err(|e| {
            let _ = fs::remove_dir(&folder);
            discard(format!(
                "cannot move the installed version {} aside ({e}); close the programs using it and run install again. Nothing was changed.",
                target.display()
            ))
        })?;
        done.push(format!("old version kept at {}", kept.display()));
        old = Some(kept);
    }
    fs::rename(&fresh, target).map_err(|e| {
        let state = match &old {
            Some(kept) if fs::rename(kept, target).is_err() => {
                format!("; move the old version back from {}", kept.display())
            }
            _ => "; the old version is back in place".into(),
        };
        discard(format!(
            "cannot move the new version to {}: {e}{state}",
            target.display()
        ))
    })?;
    Ok(done)
}

#[cfg(windows)]
fn make_link(link: &Path, target: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // mklink reads a forward slash as a switch; the quotes keep spaces and & intact.
    let quoted = |p: &Path| format!("\"{}\"", p.to_string_lossy().replace('/', "\\"));
    let out = std::process::Command::new("cmd")
        .raw_arg(format!(
            "/d /c mklink /J {} {}",
            quoted(link),
            quoted(target)
        ))
        .output()
        .map_err(|e| format!("cannot run cmd: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(not(windows))]
fn make_link(link: &Path, target: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
}

/// Removing a link leaves what it points to alone.
fn remove_link(path: &Path) -> io::Result<()> {
    fs::remove_dir(path).or_else(|_| fs::remove_file(path))
}

/// Returns what was done, or nothing when the link was already right. Only this skill's own entry
/// is ever replaced; another skill gets a link only where nothing is there.
fn link(dir: &Path, name: &str, target: &Path) -> Result<Option<String>, String> {
    let path = dir.join(name);
    let fail = |e: io::Error| format!("cannot replace {}: {e}", path.display());
    // Also true when the whole skills folder is itself a link to the target's folder.
    if same_place(&path, target) {
        return Ok(None);
    }
    let old_is_link = match fs::symlink_metadata(&path) {
        Ok(_) if name != NAME => return Ok(None),
        Ok(found) => Some(found.file_type().is_symlink()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(fail(e)),
    };
    let note = format!("linked {}", path.display());
    let Some(old_is_link) = old_is_link else {
        // Fails when something appears there in the meantime.
        make_link(&path, target).map_err(|e| format!("cannot link {}: {e}", path.display()))?;
        return Ok(Some(note));
    };
    // The new link exists before the old entry moves, so a failure never leaves the place empty.
    let fresh = dir.join(format!("{name}.new-{}", std::process::id()));
    make_link(&fresh, target).map_err(|e| format!("cannot link {}: {e}", path.display()))?;
    let undo = |e: io::Error| {
        let _ = remove_link(&fresh);
        fail(e)
    };
    let mut aside = dir.as_os_str().to_owned();
    aside.push(format!("-{NAME}.bak.{}", std::process::id()));
    let aside = PathBuf::from(aside);
    fs::rename(&path, &aside).map_err(undo)?;
    fs::rename(&fresh, &path).map_err(|e| {
        if fs::rename(&aside, &path).is_err() {
            return format!("{}; what was there is now {}", undo(e), aside.display());
        }
        undo(e)
    })?;
    if old_is_link {
        remove_link(&aside).map_err(fail)?;
        return Ok(Some(note));
    }
    Ok(Some(format!(
        "{note} (the folder that was there is now {})",
        aside.display()
    )))
}

/// Never touches a file that exists.
fn create_from(source: &Path, file: &Path) -> io::Result<bool> {
    let text = fs::read(source)?;
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
    {
        Ok(mut new) => {
            let written = new.write_all(&text);
            drop(new);
            // A cut-off file would be kept as the user's own next time.
            written
                .map(|()| true)
                .map_err(|e| match fs::remove_file(file) {
                    Ok(()) => e,
                    Err(_) => io::Error::other(format!("{e}; delete this incomplete file")),
                })
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e),
    }
}

/// A different file is the user's: it is replaced only when they ask, and kept in `backups`.
fn workflow(shipped: &Path, live: &Path, update: bool, backups: &Path) -> Result<(), String> {
    let fail = |e: io::Error| format!("cannot install {}: {e}", live.display());
    if create_from(shipped, live).map_err(fail)? {
        println!("created {}", live.display());
        return Ok(());
    }
    let (new, old) = (
        fs::read(shipped).map_err(fail)?,
        fs::read(live).map_err(fail)?,
    );
    let text = String::from_utf8_lossy;
    if drift::same_text(&text(&new), &text(&old)) {
        return Ok(());
    }
    if !update {
        println!(
            "kept your {}, which is not the skill's version ({}). agent-cast will not run until you replace it: agent-cast install --update-workflows",
            live.display(),
            shipped.display()
        );
        return Ok(());
    }
    let kept = backup_folder(backups)?.join(live.file_name().unwrap_or_default());
    fs::copy(live, &kept).map_err(fail)?;
    // T3 loads every .ts file here the moment it appears, so the new one is never half written.
    let mut fresh = live.as_os_str().to_owned();
    fresh.push(format!(".new-{}", std::process::id()));
    fs::write(&fresh, &new)
        .and_then(|()| fs::rename(&fresh, live))
        .map_err(|e| {
            let _ = fs::remove_file(&fresh);
            fail(e)
        })?;
    println!(
        "updated {} (old version kept at {})",
        live.display(),
        kept.display()
    );
    Ok(())
}

fn install(paths: &Paths, update_workflows: bool) -> Result<(), String> {
    if let Some(message) = drift::program(&paths.root) {
        return Err(message);
    }
    let config = paths.config();
    let roles = config.join("roles.yaml");
    if !present(&roles) && present(&config.join("roles.yml")) {
        return Err(format!(
            "found {} but no roles.yaml: rename it to roles.yaml",
            config.join("roles.yml").display()
        ));
    }
    let casting = Casting::load(&paths.root)?;
    let skills = paths.home.join(".agents").join("skills");
    fs::create_dir_all(&skills).map_err(|e| format!("cannot create {}: {e}", skills.display()))?;
    let target = paths.skill();
    if !same_place(&paths.root, &target) {
        for note in replace(&paths.root, &target, &config.join("backups"))? {
            println!("{note}");
        }
    }
    println!("{NAME} installed at {}", target.display());

    let mut failed = Vec::new();
    let mut wanted = vec![(NAME.to_string(), target.clone())];
    for skill in casting.skills() {
        let source = skills.join(&skill);
        if source.join("SKILL.md").exists() {
            wanted.push((skill, source));
        } else {
            eprintln!(
                "WARNING: no SKILL.md for skill \"{skill}\" at {}",
                source.display()
            );
        }
    }
    for dir in link_dirs(&paths.home) {
        if let Err(e) = fs::create_dir_all(&dir) {
            failed.push(format!("cannot create {}: {e}", dir.display()));
            continue;
        }
        for (name, source) in &wanted {
            match link(&dir, name, source) {
                Ok(Some(note)) => println!("{note}"),
                Ok(None) => {}
                Err(message) => failed.push(message),
            }
        }
    }

    for name in drift::WORKFLOWS {
        failed.extend(
            workflow(
                &target.join("workflows").join(name),
                &paths.workflows().join(name),
                update_workflows,
                &config.join("backups"),
            )
            .err(),
        );
    }
    match create_from(&target.join("roles.example.yaml"), &roles) {
        Ok(true) => println!("created {} (edit it to choose models)", roles.display()),
        Ok(false) => println!("kept your {}", roles.display()),
        Err(e) => failed.push(format!("cannot create {}: {e}", roles.display())),
    }
    if failed.is_empty() {
        println!("Start a new T3 Code thread so each provider loads the skill.");
        Ok(())
    } else {
        Err(failed.join("\nERROR: "))
    }
}

pub fn command(paths: &Paths, update_workflows: bool) -> i32 {
    match install(paths, update_workflows) {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("ERROR: {message}");
            1
        }
    }
}

#[test]
fn installs_at_the_same_moment_never_share_a_backup_folder() {
    let backups = std::env::temp_dir().join(format!("acast-backups-{}", std::process::id()));
    let folders: Vec<_> = std::thread::scope(|scope| {
        let all: Vec<_> = (0..16)
            .map(|_| scope.spawn(|| backup_folder(&backups).unwrap()))
            .collect();
        all.into_iter().map(|one| one.join().unwrap()).collect()
    });
    let different: std::collections::BTreeSet<_> = folders.iter().collect();
    let _ = fs::remove_dir_all(&backups);
    assert_eq!(different.len(), folders.len());
}
