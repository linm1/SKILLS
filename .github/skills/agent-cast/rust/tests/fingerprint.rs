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
