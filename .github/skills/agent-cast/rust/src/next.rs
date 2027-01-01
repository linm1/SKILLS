//! `next`: what the lead does about a build job, decided from what T3 says about its workflow run.
//! It only ever calls `t3 workflow show` and `t3 workflow list`: it starts, resumes and cancels nothing.

use crate::print_json;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::io::{ErrorKind, Read};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const WORKFLOW: &str = "plan-build-review";
const FULL_ACCESS: &str = "full-access/default";
/// The user lets such a thread start a run and follow it through the command line, and nothing else.
const START_ONLY: &str = "auto/default";
/// The start of the reason that the lead gives when it cancels a run to do the job itself.
const OUR_CANCEL: &str = "agent-cast fallback:";
const OPEN: [&str; 3] = ["running", "waiting", "paused"];
const ENDED: [&str; 4] = ["completed", "stopped", "skipped", "cancelled"];
/// The most that `t3 workflow list` gives at once.
const PAGE: usize = 500;
/// Longer without an answer is an error.
const ANSWER_LIMIT: Duration = Duration::from_secs(60);
const WAIT_PAUSE: Duration = Duration::from_secs(60);
const MISSING: &str = "the t3 command is not there";

pub struct Args<'a> {
    /// `<runtimeMode>/<interactionMode>` of the lead's thread.
    pub access: &'a str,
    pub run: Option<&'a str>,
    pub start_error: Option<&'a str>,
    /// Runs, with commas, that the lead has looked at and that are other jobs.
    pub others: Option<&'a str>,
    /// The `question` values, with commas, that the user has been told about.
    pub asked: Option<&'a str>,
    pub wait: bool,
}

struct Step {
    name: String,
    kind: String,
    open: bool,
    thread: Option<String>,
}

struct Run {
    id: String,
    status: String,
    detail: String,
    technical: bool,
    resumes: bool,
    retired: bool,
    steps: Vec<Step>,
}

struct Decision {
    action: &'static str,
    reason: String,
    /// What the user must settle in T3, as `<run>/<step>`.
    question: Option<String>,
    cancel: Vec<String>,
    threads: Vec<Value>,
}

fn decision(action: &'static str, reason: impl Into<String>) -> Decision {
    Decision {
        action,
        reason: reason.into(),
        question: None,
        cancel: Vec::new(),
        threads: Vec::new(),
    }
}

fn without_a_run(args: &Args) -> Result<Decision, String> {
    if ![FULL_ACCESS, START_ONLY].contains(&args.access) {
        return Ok(decision(
            "use_skill",
            format!(
                "this thread has {} access: only {FULL_ACCESS} and {START_ONLY} may start the workflow",
                args.access
            ),
        ));
    }
    let Some(error) = args.start_error else {
        return Ok(decision("start", "no run yet: start the workflow"));
    };
    // The start may have worked and only its reply was lost: without a list nobody can tell, and an open run or
    // the newest one, which may have ended already, can be this job until the lead has looked at it.
    let limit = PAGE.to_string();
    let listed = match t3(&["list", "--json", "--limit", &limit], None) {
        Err(e) if e == MISSING => json!([]),
        Err(e) => return Err(format!("the start failed ({error}) and {e}")),
        Ok(listed) => listed,
    };
    let others: Vec<&str> = args.others.unwrap_or_default().split(',').collect();
    let mut unknown = Vec::new();
    let mut newest = true;
    for row in listed.as_array().ok_or("T3 gave no list of runs")? {
        if string(row, "workflow")? != WORKFLOW {
            continue;
        }
        let (id, status) = (string(row, "runId")?, string(row, "status")?);
        if (newest || !ENDED.contains(&status)) && !others.contains(&id) {
            let title = row["title"].as_str().unwrap_or("no title");
            unknown.push(format!("{id} ({status}: {title})"));
        }
        newest = false;
    }
    if !unknown.is_empty() {
        return Err(format!(
            "the start failed ({error}), but one of these runs may be this job: {}. Follow the one that is this job with --run, or name them all with --others when none is",
            unknown.join(", ")
        ));
    }
    Ok(decision(
        "use_skill",
        format!("the workflow could not be started: {error}"),
    ))
}

/// `runs` is the run and then its child runs. The first rule that fits wins.
fn open_or_ended(runs: &[Run], full_access: bool, asked: &[&str]) -> Decision {
    let run = &runs[0];
    let (status, detail) = (run.status.as_str(), run.detail.as_str());
    match status {
        "completed" | "skipped" => {
            return decision("report", format!("the run is {status}: read its result"))
        }
        "stopped" if run.technical => {
            return decision(
                "use_skill",
                format!("the workflow stopped for a technical reason: {detail}"),
            )
        }
        "stopped" => return decision("report", format!("the run stopped: {detail}")),
        "cancelled" if detail.starts_with(OUR_CANCEL) => {
            return decision("use_skill", format!("the run was cancelled: {detail}"))
        }
        "cancelled" => return decision("report", format!("the run was cancelled: {detail}")),
        _ => {}
    }
    let live = || runs.iter().filter(|r| OPEN.contains(&r.status.as_str()));
    // A paused run without a time to resume, or of a removed version, never goes on by itself.
    let stuck = |r: &&Run| r.retired || (r.status == "paused" && !r.resumes);
    let told = |question: &str| asked.contains(&question);
    let pause = |r: &Run| format!("{}/paused", r.id);
    if let Some(stuck) = live().find(|r| stuck(r) && (full_access || !told(&pause(r)))) {
        let reason = format!("run {} is paused for good", stuck.id);
        if !full_access {
            let mut ask = decision(
                "ask_user",
                format!(
                    "{reason}. A paused run can still wake up, so the user must cancel it first, not you. To go on without the workflow: t3 workflow cancel {0} --reason \"{OUR_CANCEL} <why>\". To only stop the job: t3 workflow cancel {0} --reason \"stopped by the user\"",
                    run.id
                ),
            );
            ask.question = Some(pause(stuck));
            return ask;
        }
        let mut cancel = decision("cancel_then_skill", reason);
        cancel.cancel.push(run.id.clone());
        return cancel;
    }
    // Before a pause that ends by itself: that one can take more than an hour.
    let mut questions = live().flat_map(|r| r.steps.iter().map(move |s| (r, s)));
    if let Some((asking, step)) =
        questions.find(|(r, s)| s.kind == "ask" && s.open && !told(&format!("{}/{}", r.id, s.name)))
    {
        let mut ask = decision(
            "ask_user",
            format!(
                "run {} has an open question in T3: {}{}",
                asking.id,
                step.name,
                if full_access {
                    ""
                } else {
                    ". Only the user answers it, not you"
                }
            ),
        );
        ask.question = Some(format!("{}/{}", asking.id, step.name));
        return ask;
    }
    if let Some(paused) = live().find(|r| r.status == "paused" && r.resumes) {
        return decision(
            "wait",
            format!("run {} is paused and T3 resumes it", paused.id),
        );
    }
    decision("wait", format!("the run is {status}"))
}

/// Every agent thread of the run and its child runs, each named at its first step: a part's builder at
/// `build-start` of the part, not at a later step of the parent that used the thread again.
fn threads(runs: &[Run]) -> Vec<Value> {
    let mut seen = BTreeSet::new();
    let steps = runs[1..]
        .iter()
        .chain(&runs[..1])
        .flat_map(|r| r.steps.iter().map(move |s| (r, s)));
    steps
        .filter_map(|(run, step)| {
            let thread = step.thread.as_deref()?;
            seen.insert(thread)
                .then(|| json!({"runId": run.id, "step": step.name, "threadId": thread}))
        })
        .collect()
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a Value, String> {
    value.get(key).ok_or(format!("T3 gave no \"{key}\""))
}

fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    field(value, key)?
        .as_str()
        .ok_or(format!("T3 gave a \"{key}\" that is not text"))
}

fn optional<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match field(value, key)? {
        Value::Null => Ok(None),
        _ => string(value, key).map(Some),
    }
}

/// The workflow's name and the run, from `workflow show`. Anything unexpected is an error.
fn parse(shown: &Value, id: &str) -> Result<(String, Run), String> {
    let run = field(shown, "run")?;
    let status = string(run, "status")?;
    if !OPEN.contains(&status) && !ENDED.contains(&status) {
        return Err(format!("T3 gave the unknown state \"{status}\""));
    }
    if string(run, "runId")? != id {
        return Err("T3 showed another run".into());
    }
    // T3 leaves the field out when a run has no tags.
    let tags: &[Value] = match run.get("tags") {
        None => &[],
        Some(tags) => tags.as_array().ok_or("T3 gave no list of tags")?,
    };
    let steps = field(shown, "steps")?
        .as_array()
        .ok_or("T3 gave no list of steps")?
        .iter()
        .map(|step| {
            Ok(Step {
                name: string(step, "name")?.into(),
                kind: string(step, "kind")?.into(),
                open: optional(step, "endedAt")?.is_none(),
                thread: optional(step, "threadId")?.map(String::from),
            })
        })
        .collect::<Result<_, String>>()?;
    let workflow = string(run, "workflow")?.to_string();
    let run = Run {
        id: id.into(),
        status: status.into(),
        detail: optional(run, "detail")?.unwrap_or("").into(),
        technical: tags.iter().any(|t| t == "technical-stop"),
        resumes: optional(run, "resumesAt")?.is_some(),
        retired: field(run, "retired")?
            .as_bool()
            .ok_or("T3 gave a \"retired\" that is not true or false")?,
        steps,
    };
    Ok((workflow, run))
}

fn show(id: &str) -> Result<(String, Run), String> {
    let shown = t3(&["show", id, "--json"], None)?;
    parse(&shown, id).map_err(|e| format!("run {id}: {e}"))
}

/// The run and its child runs. A child is newer than its parent, so the list is read up to the parent.
fn read(id: &str) -> Result<Vec<Run>, String> {
    let (workflow, run) = show(id)?;
    if workflow != WORKFLOW {
        return Err(format!(
            "run {id} is a run of {workflow}, not of {WORKFLOW}"
        ));
    }
    let mut runs = vec![run];
    let limit = PAGE.to_string();
    let mut before = String::new();
    let mut found = false;
    loop {
        let mut args = vec!["list", "--json", "--limit", &limit];
        if !before.is_empty() {
            args.extend(["--before", &before]);
        }
        let page = t3(&args, None)?;
        let rows = page.as_array().ok_or("T3 gave no list of runs")?;
        for row in rows {
            let row_id = string(row, "runId")?;
            found |= row_id == id;
            if optional(row, "parentRunId")? == Some(id) {
                runs.push(show(row_id)?.1);
            }
        }
        match rows.last() {
            Some(last) if rows.len() >= PAGE && !found => {
                let last = string(last, "runId")?;
                if last == before {
                    return Err("T3 gave the same page of runs twice".into());
                }
                before = last.to_string();
            }
            _ => break,
        }
    }
    // A list without an open run itself may lack its parts too. An ended run is decided without them.
    if !found && OPEN.contains(&runs[0].status.as_str()) {
        return Err(format!("T3's list of runs does not have run {id}"));
    }
    Ok(runs)
}

/// `T3CODE_CLI_PATH` may be a program, a .cmd file or a script.
fn start(program: &OsStr, args: &[&str], input: Option<&str>) -> std::io::Result<Child> {
    let extension = Path::new(program).extension().and_then(OsStr::to_str);
    let interpreter = match extension {
        Some("js" | "mjs" | "cjs") => Some("node"),
        Some("sh") => Some("sh"),
        _ => None,
    };
    let mut command = Command::new(interpreter.map_or(program, OsStr::new));
    if interpreter.is_some() {
        command.arg(program);
    }
    command.arg("workflow").args(args);
    if let Some(input) = input {
        command.arg("--input");
        // For a .cmd file Rust doubles quotes, and T3's program takes a doubled quote for the end of the argument.
        #[cfg(windows)]
        command.raw_arg(format!("\"{}\"", input.replace('"', "\\\"")));
        #[cfg(not(windows))]
        command.arg(input);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        let mut all = Vec::new();
        if let Some(mut pipe) = pipe {
            // A cut answer is not JSON, which is reported.
            let _ = pipe.read_to_end(&mut all);
        }
        let _ = send.send(all);
    });
    receive
}

/// Success, output and error output of a started program, or an error when it takes longer than `limit`.
fn finish(mut child: Child, limit: Duration) -> Result<(bool, Vec<u8>, Vec<u8>), String> {
    let (out, err) = (drain(child.stdout.take()), drain(child.stderr.take()));
    let end = Instant::now() + limit;
    let left = || end.saturating_duration_since(Instant::now());
    if let (Ok(out), Ok(err)) = (out.recv_timeout(left()), err.recv_timeout(left())) {
        loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                return Ok((status.success(), out, err));
            }
            if left().is_zero() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
    // shortcut: this ends a .cmd or script wrapper, not what it started; a process tree kill if that is ever left over.
    let _ = child.kill();
    let _ = child.wait();
    Err(format!("no answer within {} seconds", limit.as_secs()))
}

/// `t3 workflow <args>`, which must print JSON. Errors name only the first two: a payload can follow.
/// `input` must come from `start::payload`: on Windows it goes to cmd.exe without any other protection.
pub fn t3(args: &[&str], input: Option<&str>) -> Result<Value, String> {
    let what = format!("t3 workflow {}", args[..2].join(" "));
    let named = std::env::var_os("T3CODE_CLI_PATH").filter(|v| !v.is_empty());
    let started = match &named {
        Some(program) => start(program, args, input),
        // Windows finds only an .exe by a bare name.
        None => start(OsStr::new("t3"), args, input).or_else(|e| {
            if cfg!(windows) && e.kind() == ErrorKind::NotFound {
                start(OsStr::new("t3.cmd"), args, input)
            } else {
                Err(e)
            }
        }),
    };
    let child = started.map_err(|e| match e.kind() {
        ErrorKind::NotFound => MISSING.to_string(),
        _ => format!("`{what}` did not start: {e}"),
    })?;
    let (ok, out, err) = finish(child, ANSWER_LIMIT).map_err(|e| format!("`{what}`: {e}"))?;
    if !ok {
        let said = if err.is_empty() { &out } else { &err };
        return Err(format!(
            "`{what}` failed: {}",
            String::from_utf8_lossy(said).trim()
        ));
    }
    serde_json::from_slice(&out).map_err(|e| format!("`{what}` printed what is not JSON: {e}"))
}

fn until_settled(
    mut look: impl FnMut() -> Result<Decision, String>,
    mut pause: impl FnMut(),
) -> Result<Decision, String> {
    loop {
        let found = look()?;
        if found.action != "wait" {
            return Ok(found);
        }
        pause();
    }
}

pub fn command(args: &Args) -> i32 {
    let decided = match args.run {
        None => without_a_run(args),
        Some(id) => {
            let asked: Vec<&str> = args.asked.unwrap_or_default().split(',').collect();
            let look = || {
                let runs = read(id)?;
                let mut found = open_or_ended(&runs, args.access == FULL_ACCESS, &asked);
                found.threads = threads(&runs);
                Ok(found)
            };
            if args.wait {
                until_settled(look, || thread::sleep(WAIT_PAUSE))
            } else {
                look()
            }
        }
    };
    match decided {
        Ok(found) => {
            print_json(&json!({
                "action": found.action,
                "reason": found.reason,
                "question": found.question,
                "cancel": found.cancel,
                "threads": found.threads,
            }));
            0
        }
        Err(message) => {
            eprintln!("ERROR: {message}\nWhat the run does is unknown, which is not a failed run: run the command again.");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_reads_again_until_the_action_is_not_wait() {
        let mut reads = ["wait", "wait", "report"].into_iter();
        let mut pauses = 0;
        let found = until_settled(|| Ok(decision(reads.next().unwrap(), "")), || pauses += 1);
        assert_eq!((found.unwrap().action, pauses), ("report", 2));
        let failed = until_settled(|| Err("gone".into()), || unreachable!());
        assert_eq!(failed.err().as_deref(), Some("gone"));
    }

    #[test]
    fn a_program_that_hangs_is_an_error_not_a_hang() {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd");
            command.args(["/d", "/c", "ping -n 20 127.0.0.1"]);
            command
        } else {
            let mut command = Command::new("sleep");
            command.arg("20");
            command
        };
        let child = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let started = Instant::now();
        let error = finish(child, Duration::from_secs(1)).unwrap_err();
        assert!(error.contains("no answer within 1 seconds"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
