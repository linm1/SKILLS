mod casting;
mod catalog;
mod drift;
mod fingerprint;
mod install;
mod model_id;
mod models;
mod next;
mod resolve;
mod role;
mod roles_file;
mod start;
mod validate;
mod warnings;
mod workflows;

use std::collections::BTreeMap;
use std::path::PathBuf;

const USAGE: &str = "usage: agent-cast <command>
  resolve [--capabilities F] [--roles F] [--defaults F] [--lead PROVIDER[/MODEL]]
  validate [--root D] [--capabilities F] [--workflow F]
  fingerprint [DIR]
  install [--update-workflows]
  next --access RUNTIME/INTERACTION [--run ID] [--start-error TEXT] [--others ID,...] [--asked QUESTION,...] [--wait]
  start WORKFLOW --key KEY --input-file F
  models";

pub struct Paths {
    pub home: PathBuf,
    pub t3: PathBuf,
    /// Set when T3 is told to read its workflows from another folder.
    pub t3_workflows: Option<PathBuf>,
    /// The skill folder: the parent of the folder that holds the exe.
    pub root: PathBuf,
}

impl Paths {
    pub fn config(&self) -> PathBuf {
        self.home.join(".config").join("agent-cast")
    }

    /// Where the skill is installed.
    pub fn skill(&self) -> PathBuf {
        self.home.join(".agents").join("skills").join("agent-cast")
    }

    pub fn workflows(&self) -> PathBuf {
        self.t3_workflows
            .clone()
            .unwrap_or_else(|| self.t3.join("workflows"))
    }

    fn find() -> Result<Self, String> {
        let var = |name: &str| {
            std::env::var_os(name)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        // Git Bash on Windows also sets HOME, so the system's own variable goes first.
        let (first, second) = if cfg!(windows) {
            ("USERPROFILE", "HOME")
        } else {
            ("HOME", "USERPROFILE")
        };
        let home = var(first)
            .or_else(|| var(second))
            .ok_or("neither USERPROFILE nor HOME is set")?;
        let t3 = var("T3CODE_HOME").unwrap_or_else(|| home.join(".t3"));
        let exe = std::env::current_exe().map_err(|e| format!("cannot find the exe: {e}"))?;
        let root = exe
            .parent()
            .and_then(|bin| bin.parent())
            .ok_or("the exe has no skill folder above it")?;
        Ok(Paths {
            home,
            t3,
            t3_workflows: var("T3CODE_WORKFLOWS"),
            root: root.to_path_buf(),
        })
    }
}

pub fn print_json(value: &serde_json::Value) {
    println!(
        "{}",
        serde_json::to_string_pretty(value).expect("a JSON value always prints")
    );
}

/// `--flag value` pairs, only the allowed ones.
fn flags<'a>(args: &'a [String], allowed: &[&str]) -> Option<BTreeMap<&'a str, &'a str>> {
    args.chunks(2)
        .map(|pair| match pair {
            [flag, value] if allowed.contains(&flag.as_str()) && !value.starts_with("--") => {
                Some((flag.as_str(), value.as_str()))
            }
            _ => None,
        })
        .collect()
}

fn run(args: &[String], paths: &Paths) -> Option<i32> {
    let (command, rest) = args.split_first()?;
    match command.as_str() {
        "resolve" => {
            let flags = flags(rest, &["--capabilities", "--roles", "--defaults", "--lead"])?;
            let args = resolve::Args {
                capabilities: flags.get("--capabilities").copied(),
                roles: flags.get("--roles").copied(),
                defaults: flags.get("--defaults").copied(),
                lead: flags.get("--lead").copied(),
            };
            Some(resolve::command(&args, paths))
        }
        "validate" => {
            let flags = flags(rest, &["--root", "--capabilities", "--workflow"])?;
            let args = validate::Args {
                root: flags.get("--root").copied(),
                capabilities: flags.get("--capabilities").copied(),
                workflow: flags.get("--workflow").copied(),
            };
            Some(validate::command(&args, paths))
        }
        "fingerprint" => match rest {
            [] => Some(fingerprint::command(".")),
            [dir] if !dir.starts_with("--") => Some(fingerprint::command(dir)),
            _ => None,
        },
        "install" => match rest {
            [] => Some(install::command(paths, false)),
            [flag] if flag == "--update-workflows" => Some(install::command(paths, true)),
            _ => None,
        },
        "next" => {
            let wait = rest.iter().any(|a| a == "--wait");
            let rest: Vec<String> = rest.iter().filter(|a| *a != "--wait").cloned().collect();
            let flags = flags(
                &rest,
                &["--access", "--run", "--start-error", "--others", "--asked"],
            )?;
            let access = flags.get("--access").copied()?;
            access
                .split_once('/')
                .filter(|(runtime, interaction)| !runtime.is_empty() && !interaction.is_empty())?;
            Some(next::command(&next::Args {
                access,
                run: flags.get("--run").copied(),
                start_error: flags.get("--start-error").copied(),
                others: flags.get("--others").copied(),
                asked: flags.get("--asked").copied(),
                wait,
            }))
        }
        "start" => {
            let (workflow, rest) = rest.split_first().filter(|(w, _)| !w.starts_with('-'))?;
            let flags = flags(rest, &["--key", "--input-file"])?;
            let (key, file) = (flags.get("--key")?, flags.get("--input-file")?);
            Some(start::command(workflow, key, file))
        }
        "models" if rest.is_empty() => Some(models::command(paths)),
        _ => None,
    }
}

fn main() {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    let paths = match Paths::find() {
        Ok(paths) => paths,
        Err(message) => {
            eprintln!("ERROR: {message}");
            std::process::exit(1);
        }
    };
    let code = run(&args, &paths).unwrap_or_else(|| {
        eprintln!("{USAGE}");
        2
    });
    std::process::exit(code);
}
