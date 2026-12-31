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
struct Digest {
    hash: DefaultHasher,
    /// Compare a file that cannot be read by its size and date instead of giving up.
    lenient: bool,
}

impl Write for Digest {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.hash.write(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Digest {
    /// The length keeps neighbouring parts from running into each other.
    fn part(&mut self, bytes: &[u8]) {
        self.hash.write_u64(bytes.len() as u64);
        self.hash.write(bytes);
    }

    fn file(&mut self, file: &Path) -> Result<(), String> {
        let fail = |e: io::Error| format!("cannot read {}: {e}", file.display());
        let mut open = fs::File::open(file).map_err(fail)?;
        self.hash.write_u64(open.metadata().map_err(fail)?.len());
        io::copy(&mut open, self).map_err(fail)?;
        Ok(())
    }

    /// A file, a link (its target, never followed) or a folder's whole content.
    fn entry(&mut self, path: &Path, relative: &str) -> Result<(), String> {
        let read = self.read_entry(path, relative);
        let Err(message) = &read else { return read };
        if !self.lenient {
            return read;
        }
        eprintln!("WARNING: {message}; only its size and date are compared");
        self.part(b"unreadable");
        self.part(relative.as_bytes());
        if let Ok(found) = fs::symlink_metadata(path) {
            self.part(format!("{} {:?}", found.len(), found.modified().ok()).as_bytes());
        }
        Ok(())
    }

    fn read_entry(&mut self, path: &Path, relative: &str) -> Result<(), String> {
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
        } else if kind.is_file() {
            self.part(b"file");
            self.part(relative.as_bytes());
            self.file(path)?;
        } else {
            // A pipe or socket: opening it could wait forever.
            self.part(b"special");
            self.part(relative.as_bytes());
        }
        Ok(())
    }
}

/// In a tool folder, or a file that is skipped everywhere. Git ends a folder's name with "/".
fn skipped(name: &str) -> bool {
    let (folders, file) = name.rsplit_once('/').unwrap_or(("", name));
    file == ".DS_Store" || folders.split('/').any(|f| SKIPPED_DIRS.contains(&f))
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
    let mut digest = Digest {
        hash: DefaultHasher::new(),
        lenient: false,
    };
    if git(dir, &["rev-parse", "--git-dir"]).is_none() {
        // Links are not followed inside the folder, but the folder itself may be reached through one.
        let root =
            fs::canonicalize(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
        digest.entry(&root, "")?;
        return Ok(digest.hash.finish());
    }
    // Git names ignored files from the top of the repository.
    let top = git(dir, &["rev-parse", "--show-toplevel"])
        .ok_or_else(|| format!("{} is not in a git working tree", dir.display()))?;
    let top = String::from_utf8_lossy(&top);
    let dir = Path::new(top.trim_end_matches(['\r', '\n']));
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
    // Ignored files such as .env: git reports no change to them. Only their hash leaves this program.
    digest.lenient = true;
    let status = [
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "-uall",
        "--ignored=matching",
    ];
    for entry in run(&status)?.split(|b| *b == 0) {
        let Some(name) = entry.strip_prefix(b"!! ") else {
            continue;
        };
        let name = String::from_utf8_lossy(name);
        if !skipped(&name) {
            let name = name.trim_end_matches('/');
            digest.entry(&dir.join(name), name)?;
        }
    }
    Ok(digest.hash.finish())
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
