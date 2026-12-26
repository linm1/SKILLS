//! One hash of a checkout's state, to tell whether a read-only child changed something.

use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::Hasher;
use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, Stdio};

const SKIPPED_DIRS: [&str; 6] = [
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".pytest_cache",
];

// DefaultHasher is enough: hashes are only ever compared between runs of the same exe.
struct Digest(DefaultHasher);

impl Write for Digest {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.write(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Digest {
    /// The length keeps neighbouring parts from running into each other.
    fn part(&mut self, bytes: &[u8]) {
        self.0.write_u64(bytes.len() as u64);
        self.0.write(bytes);
    }

    fn file(&mut self, file: &Path) -> Result<(), String> {
        let fail = |e: io::Error| format!("cannot read {}: {e}", file.display());
        let mut open = fs::File::open(file).map_err(fail)?;
        self.0.write_u64(open.metadata().map_err(fail)?.len());
        io::copy(&mut open, self).map_err(fail)?;
        Ok(())
    }

    /// A file, a link (its target, never followed) or a folder's whole content.
    fn entry(&mut self, path: &Path, relative: &str) -> Result<(), String> {
        let fail = |e: io::Error| format!("cannot read {}: {e}", path.display());
        let kind = fs::symlink_metadata(path).map_err(fail)?.file_type();
        if kind.is_symlink() {
            self.part(b"link");
            self.part(relative.as_bytes());
            self.part(
                fs::read_link(path)
                    .map_err(fail)?
                    .to_string_lossy()
                    .as_bytes(),
            );
        } else if kind.is_dir() {
            let mut names = Vec::new();
            for child in fs::read_dir(path).map_err(fail)? {
                let child = child.map_err(fail)?;
                let is_dir = child.file_type().map_err(fail)?.is_dir();
                let name = child.file_name();
                let skipped = if is_dir {
                    SKIPPED_DIRS.iter().any(|d| name == *d)
                } else {
                    name == ".DS_Store"
                };
                if !skipped {
                    names.push(name);
                }
            }
            names.sort();
            for name in names {
                self.entry(
                    &path.join(&name),
                    &format!("{relative}/{}", name.to_string_lossy()),
                )?;
            }
        } else {
            self.part(b"file");
            self.part(relative.as_bytes());
            self.file(path)?;
        }
        Ok(())
    }
}

fn git(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = Command::new("git")
        .args(["--no-optional-locks", "-c", "core.quotePath=false"])
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn fingerprint(dir: &Path) -> Result<u64, String> {
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    let mut digest = Digest(DefaultHasher::new());
    if git(dir, &["rev-parse", "--git-dir"]).is_none() {
        // Links are not followed inside the folder, but the folder itself may be reached through one.
        let root =
            fs::canonicalize(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
        digest.entry(&root, "")?;
        return Ok(digest.0.finish());
    }
    let run = |args: &[&str]| {
        git(dir, args).ok_or_else(|| format!("git {} failed in {}", args.join(" "), dir.display()))
    };
    let head = git(dir, &["rev-parse", "HEAD"]);
    digest.part(head.as_deref().unwrap_or(b"NO_HEAD"));
    digest.part(&run(&["status", "--porcelain=v1", "-uall"])?);
    let diff: &[&str] = if head.is_some() {
        &["diff", "HEAD", "--binary"]
    } else {
        &["diff", "--binary"]
    };
    digest.part(&run(diff)?);
    // What is staged can change while the files, and so the diff above, stay the same.
    digest.part(&run(&["diff", "--cached", "--binary"])?);
    for name in run(&["ls-files", "-z", "--others", "--exclude-standard"])?.split(|b| *b == 0) {
        if !name.is_empty() {
            let name = String::from_utf8_lossy(name);
            // A nested repository is listed as "folder/".
            let name = name.trim_end_matches('/');
            digest.entry(&dir.join(name), name)?;
        }
    }
    Ok(digest.0.finish())
}

pub fn command(dir: &str) -> i32 {
    match fingerprint(Path::new(dir)) {
        Ok(hash) => {
            println!("{hash:016x}");
            0
        }
        Err(message) => {
            eprintln!("ERROR: {message}");
            1
        }
    }
}
