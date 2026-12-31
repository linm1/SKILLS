mod common;

use common::*;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

fn git(dir: &Path, args: &[&str]) {
    let out = output(
        Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "-c",
                "core.autocrlf=false",
            ])
            .args(args)
            .current_dir(dir),
    );
    assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
}

fn print_of(sandbox: &Sandbox, dir: &Path) -> String {
    let out = sandbox.run(&["fingerprint", dir.to_str().unwrap()]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    out.stdout.trim().to_string()
}

#[test]
fn every_change_to_a_repository_changes_the_hash() {
    let sandbox = Sandbox::new();
    let repo = sandbox.path("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    let file = repo.join("a.txt");
    fs::write(&file, "one\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-qm", "first"]);

    let clean = print_of(&sandbox, &repo);
    assert_eq!(clean, print_of(&sandbox, &repo), "same twice");
    git(&repo, &["status"]);
    assert_eq!(
        clean,
        print_of(&sandbox, &repo),
        "git status in between changes nothing"
    );

    fs::write(&file, "two\n").unwrap();
    let edited = print_of(&sandbox, &repo);
    assert_ne!(clean, edited, "edit");
    git(&repo, &["add", "a.txt"]);
    let staged = print_of(&sandbox, &repo);
    fs::write(&file, "three\n").unwrap();
    assert_ne!(staged, print_of(&sandbox, &repo), "stage and edit");

    let before = print_of(&sandbox, &repo);
    fs::write(repo.join("new.txt"), "x").unwrap();
    let added = print_of(&sandbox, &repo);
    assert_ne!(before, added, "untracked file");
    fs::write(repo.join("new.txt"), "y").unwrap();
    assert_ne!(added, print_of(&sandbox, &repo), "untracked content");
}

#[test]
fn staging_other_content_counts_even_when_the_files_look_the_same() {
    let sandbox = Sandbox::new();
    let repo = sandbox.path("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    let file = repo.join("a.txt");
    let stage = |staged: &str| {
        fs::write(&file, staged).unwrap();
        git(&repo, &["add", "a.txt"]);
        fs::write(&file, "end\n").unwrap();
    };
    stage("one\n");
    git(&repo, &["commit", "-qm", "first"]);
    stage("two\n");
    let before = print_of(&sandbox, &repo);
    stage("three\n");
    assert_ne!(before, print_of(&sandbox, &repo));
}

#[test]
fn a_nested_repository_is_included() {
    let sandbox = Sandbox::new();
    let repo = sandbox.path("repo");
    let nested = repo.join("inner");
    fs::create_dir_all(&nested).unwrap();
    git(&repo, &["init", "-q"]);
    git(&nested, &["init", "-q"]);
    fs::write(nested.join("f"), "1").unwrap();
    let first = print_of(&sandbox, &repo);
    fs::write(nested.join("f"), "2").unwrap();
    assert_ne!(first, print_of(&sandbox, &repo));
}

fn repo_that_ignores(sandbox: &Sandbox, patterns: &str) -> std::path::PathBuf {
    let repo = sandbox.path("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join(".gitignore"), patterns).unwrap();
    git(&repo, &["add", ".gitignore"]);
    git(&repo, &["commit", "-qm", "first"]);
    repo
}

#[test]
fn an_ignored_file_that_is_added_edited_or_deleted_changes_the_hash() {
    for name in [".env", "sub/.env", "out/deep/settings", "with space.env"] {
        let sandbox = Sandbox::new();
        let repo = repo_that_ignores(&sandbox, "*.env\nout/\n");
        sandbox.write("repo/sub/new.txt", "untracked, next to an ignored file");
        let without = print_of(&sandbox, &repo);
        sandbox.write(&format!("repo/{name}"), "KEY=one");
        let added = print_of(&sandbox, &repo);
        assert_ne!(without, added, "{name} added");
        assert_eq!(added, print_of(&sandbox, &repo), "{name} unchanged");
        // Same length, so only the content tells.
        sandbox.write(&format!("repo/{name}"), "KEY=two");
        let edited = print_of(&sandbox, &repo);
        assert_ne!(added, edited, "{name} edited");
        fs::remove_file(repo.join(name)).unwrap();
        assert_ne!(edited, print_of(&sandbox, &repo), "{name} deleted");
    }
}

#[test]
fn the_content_of_an_ignored_file_is_never_printed() {
    let sandbox = Sandbox::new();
    let repo = repo_that_ignores(&sandbox, ".env\n");
    sandbox.write("repo/.env", "TOKEN=do-not-show");
    let out = sandbox.run(&["fingerprint", repo.to_str().unwrap()]);
    let print = out.stdout.trim();
    assert!(
        print.len() == 16 && print.chars().all(|c| c.is_ascii_hexdigit()),
        "{print}"
    );
    assert_eq!(out.stderr, "");
}

#[test]
fn ignored_tool_folders_do_not_count() {
    let sandbox = Sandbox::new();
    let repo = repo_that_ignores(&sandbox, "node_modules/\n*.pyc\n.DS_Store\n");
    let first = print_of(&sandbox, &repo);
    sandbox.write("repo/node_modules/x/.env", "1");
    sandbox.write("repo/pkg/node_modules/y.js", "1");
    sandbox.write("repo/pkg/__pycache__/z.pyc", "1");
    sandbox.write("repo/.DS_Store", "1");
    assert_eq!(first, print_of(&sandbox, &repo));
}

#[test]
fn a_subfolder_stands_for_its_whole_repository() {
    let sandbox = Sandbox::new();
    let repo = repo_that_ignores(&sandbox, ".env\n");
    sandbox.write("repo/sub/a.txt", "1");
    let sub = repo.join("sub");
    let first = print_of(&sandbox, &sub);
    sandbox.write("repo/.env", "1");
    let env = print_of(&sandbox, &sub);
    assert_ne!(first, env, "ignored file above the folder");
    sandbox.write("repo/sub/a.txt", "2");
    assert_ne!(
        env,
        print_of(&sandbox, &sub),
        "untracked file in the folder"
    );
}

/// A program can hold an ignored file open, such as a database: that must not stop every read scene.
#[cfg(windows)]
#[test]
fn a_locked_ignored_file_is_compared_by_size_and_date() {
    use std::os::windows::fs::OpenOptionsExt;
    let sandbox = Sandbox::new();
    let repo = repo_that_ignores(&sandbox, "data/\n");
    let file = sandbox.write("repo/data/a.db", "1");
    sandbox.write("repo/data/z.env", "1");
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&file)
        .unwrap();
    let out = sandbox.run(&["fingerprint", repo.to_str().unwrap()]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(out.stderr.contains("a.db"), "{}", out.stderr);
    assert_eq!(out.stdout.trim(), print_of(&sandbox, &repo));
    sandbox.write("repo/data/z.env", "2");
    assert_ne!(
        out.stdout.trim(),
        print_of(&sandbox, &repo),
        "files after it"
    );
    drop(held);
}

#[test]
fn a_repository_without_a_commit_works() {
    let sandbox = Sandbox::new();
    let repo = sandbox.path("fresh");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("a"), "1").unwrap();
    let untracked = print_of(&sandbox, &repo);
    git(&repo, &["add", "a"]);
    let staged = print_of(&sandbox, &repo);
    assert_ne!(untracked, staged);
    fs::write(repo.join("a"), "2").unwrap();
    assert_ne!(staged, print_of(&sandbox, &repo));
}

#[test]
fn a_plain_folder_hashes_paths_and_content_and_skips_tool_folders() {
    let sandbox = Sandbox::new();
    sandbox.write("plain/src/a.txt", "1");
    let dir = sandbox.path("plain");
    let first = print_of(&sandbox, &dir);
    assert_eq!(first, print_of(&sandbox, &dir));
    sandbox.write("plain/node_modules/x.js", "ignored");
    sandbox.write("plain/.DS_Store", "ignored");
    assert_eq!(first, print_of(&sandbox, &dir), "tool folders are skipped");
    sandbox.write("plain/src/a.txt", "2");
    let edited = print_of(&sandbox, &dir);
    assert_ne!(first, edited);
    fs::rename(dir.join("src/a.txt"), dir.join("src/b.txt")).unwrap();
    assert_ne!(edited, print_of(&sandbox, &dir), "a rename counts");
}

#[test]
fn a_missing_folder_exits_1() {
    let out = Sandbox::new().run(&["fingerprint", "no-such-folder"]);
    assert_eq!(out.code, 1);
    assert!(
        out.stdout.is_empty() && out.stderr.contains("no-such-folder"),
        "{}",
        out.stderr
    );
}

#[test]
fn an_open_stdin_does_not_hang() {
    let sandbox = Sandbox::new();
    sandbox.write("plain/a", "1");
    let mut child = sandbox
        .command(&sandbox.exe())
        .args(["fingerprint", sandbox.path("plain").to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let held = child.stdin.take();
    let started = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed().as_secs() > 30 {
            child.kill().unwrap();
            panic!("fingerprint waited on stdin");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    drop(held);
}

#[test]
fn a_folder_reached_through_a_link_is_hashed_by_content() {
    let sandbox = Sandbox::new();
    sandbox.write("real/a.txt", "1");
    let via = sandbox.path("via");
    link(&via, &sandbox.path("real"));
    let first = print_of(&sandbox, &via);
    sandbox.write("real/a.txt", "2");
    assert_ne!(first, print_of(&sandbox, &via));
}

#[cfg(not(windows))]
#[test]
fn a_file_that_becomes_a_link_counts() {
    let sandbox = Sandbox::new();
    let at = sandbox.write("plain/a", "target");
    let first = print_of(&sandbox, &sandbox.path("plain"));
    fs::remove_file(&at).unwrap();
    link(Path::new(&at), Path::new("target"));
    assert_ne!(first, print_of(&sandbox, &sandbox.path("plain")));
}
