//! The `validate` command: the bundle, its scenes, the workflows, the skill links and the models.

use crate::casting::{entries, strings, text, Casting};
use crate::role::{Resolved, Target};
use crate::roles_file::{RolesFile, MAX_WORKERS};
use crate::{catalog, drift, install, resolve, role, warnings, workflows, Paths};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const SCENES: [&str; 7] = ["plan", "check", "work", "review", "ask", "scout", "options"];
const STAGES: [&str; 6] = ["scout", "plan", "options", "check", "work", "review"];

/// The numbers under `build` in casting.json that the workflow holds as constants.
const CONSTANTS: [(&str, &str); 5] = [
    ("maxWorkers", "MAX_WORKERS"),
    ("smallMaxFiles", "SMALL_MAX_FILES"),
    ("checkRetries", "MAX_CHECK_RETRIES"),
    ("mergedReviewRounds", "MAX_MERGED_REVIEW_ROUNDS"),
    ("partStarts", "MAX_PART_STARTS"),
];
const DEPTHS: [&str; 3] = ["small", "medium", "large"];
const DEPTH_NUMBERS: [&str; 3] = ["planRounds", "reviewRounds", "reviewerCount"];

pub struct Args<'a> {
    pub root: Option<&'a str>,
    pub capabilities: Option<&'a str>,
    pub workflow: Option<&'a str>,
}

#[derive(Default)]
struct Report {
    errors: Vec<String>,
    warnings: Vec<String>,
    skills: BTreeSet<String>,
    workflows: usize,
    fingerprint_lines: usize,
    python_files: usize,
    resolved: Option<Map<String, Value>>,
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<(PathBuf, String)>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let name = entry.file_name();
        if name == ".git" || name == "node_modules" || relative == "rust/target" {
            continue;
        }
        if path.is_dir() {
            walk(root, &path, out);
        } else {
            out.push((path, relative));
        }
    }
}

fn cjk(c: char) -> bool {
    matches!(c, '\u{3000}'..='\u{30FF}' | '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}'
        | '\u{AC00}'..='\u{D7AF}' | '\u{F900}'..='\u{FAFF}' | '\u{FF00}'..='\u{FFEF}')
}

/// `<word>-<digit>` or `<word>-<letters>-<digit>` for the first word of any family in casting.json.
fn versioned_id(content: &str, words: &BTreeSet<String>) -> Option<String> {
    let lower = content.to_ascii_lowercase();
    words.iter().find_map(|word| {
        let prefix = format!("{word}-");
        lower.match_indices(&prefix).find_map(|(at, _)| {
            let tail = &lower[at + prefix.len()..];
            let named = tail.trim_start_matches(|c: char| c.is_ascii_lowercase());
            let tail = if named.len() < tail.len() {
                named.strip_prefix('-').unwrap_or(tail)
            } else {
                tail
            };
            let digit = tail.starts_with(|c: char| c.is_ascii_digit());
            digit.then(|| content[at..content.len() - tail.len() + 1].to_string())
        })
    })
}

fn families(casting: &Casting) -> BTreeSet<String> {
    let names = casting.role_names();
    let family = names.iter().map(|r| text(casting.role(r), "family"));
    family
        .filter(|f| !f.is_empty())
        .map(str::to_ascii_lowercase)
        .collect()
}

/// The first word of every family, such as `claude`.
fn family_words(casting: &Casting) -> BTreeSet<String> {
    let first = |f: &String| f.split('-').next().map(String::from);
    families(casting).iter().filter_map(first).collect()
}

fn bundle(root: &Path, casting: &Casting, report: &mut Report) {
    let (words, families) = (family_words(casting), families(casting));
    let mut files = Vec::new();
    walk(root, root, &mut files);
    for (path, relative) in files {
        if relative.ends_with(".py") {
            report.python_files += 1;
            report.errors.push(format!(
                "Python files forbidden in agent-cast bundle: {relative}"
            ));
        }
        if relative.ends_with(".exe") {
            continue;
        }
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) => {
                report.errors.push(format!("cannot read {relative}: {e}"));
                continue;
            }
        };
        if bytes.contains(&0) {
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        // The licence's copyright line has the original author's Chinese name, which MIT keeps.
        let notice = relative == "upstream/LICENSE";
        if let Some(found) = content.chars().find(|c| !notice && cjk(*c)) {
            report
                .errors
                .push(format!("CJK character found in {relative}: \"{found}\""));
        }
        let checked = [".md", ".json", ".yaml"]
            .iter()
            .any(|e| relative.ends_with(e))
            && !relative.starts_with("rust/");
        if let Some(found) = checked.then(|| versioned_id(&content, &words)).flatten() {
            report.errors.push(format!(
                "Versioned model id found in {relative}: \"{found}\""
            ));
        }
        // roles.example.yaml is the one place in the skill that names models.
        let named = families.iter().find(|f| content.contains(*f));
        if let Some(found) = named.filter(|_| checked && relative != "roles.example.yaml") {
            report.errors.push(format!(
                "{relative} names a model: \"{found}\". Models belong in roles.yaml"
            ));
        }
    }
    let script = root.join("scripts").join("ro-fingerprint.sh");
    match fs::read_to_string(&script) {
        Ok(content) => report.fingerprint_lines = content.lines().count(),
        Err(e) => report
            .errors
            .push(format!("cannot read {}: {e}", script.display())),
    }
    if report.fingerprint_lines >= 100 {
        report.errors.push(format!(
            "ro-fingerprint.sh lines ({}) must be < 100",
            report.fingerprint_lines
        ));
    }
}

fn front_matter(content: &str) -> Option<BTreeMap<String, String>> {
    let mut lines = content.lines();
    if lines.next()? != "---" {
        return None;
    }
    let mut fields = BTreeMap::new();
    for line in lines {
        if line.starts_with("---") {
            return Some(fields);
        }
        if let Some((key, value)) = line
            .trim()
            .split_once(':')
            .filter(|_| !line.trim().starts_with('#'))
        {
            fields.insert(key.trim().to_string(), value.trim().to_string());
        }
    }
    None
}

fn list(value: Option<&String>, separator: fn(char) -> bool) -> Vec<&str> {
    value
        .map(|v| {
            v.split(separator)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn comma(c: char) -> bool {
    c == ','
}

fn scene(root: &Path, casting: &Casting, name: &str, report: &mut Report) {
    let spec = &casting.0["scenes"][name];
    let file = format!("scenes/{name}.md");
    let Ok(content) = fs::read_to_string(root.join("scenes").join(format!("{name}.md"))) else {
        return report.errors.push(format!("Missing scene file: {file}"));
    };
    let Some(front) = front_matter(&content) else {
        return report
            .errors
            .push(format!("Missing front matter in {file}"));
    };
    let value = |key: &str| front.get(key).map(String::as_str);
    for key in ["provider", "prefer", "family", "model", "effort"] {
        if front.contains_key(key) || !spec[key].is_null() {
            report.errors.push(format!(
                "scene \"{name}\" sets \"{key}\". That belongs in roles.yaml"
            ));
        }
    }
    let mut differ = |key: &str, got: String, want: String| {
        if got != want {
            report
                .errors
                .push(format!("{file} {key} \"{got}\" != casting.json \"{want}\""));
        }
    };
    for key in ["role", "access", "independence"] {
        differ(key, value(key).unwrap_or("").into(), text(spec, key).into());
    }
    differ(
        "exec",
        value("exec").is_none_or(|v| v == "true").to_string(),
        (spec["exec"] == true).to_string(),
    );
    differ(
        "isolation",
        value("isolation").unwrap_or("shared").into(),
        text(spec, "isolation").into(),
    );
    let core = list(front.get("skills_core"), comma);
    let conditional = list(front.get("skills_conditional"), comma);
    differ(
        "skills_core",
        core.join(", "),
        strings(&spec["skillsCore"]).join(", "),
    );
    differ(
        "skills_conditional",
        conditional.join(", "),
        strings(&spec["skillsConditional"]).join(", "),
    );
    let parallel = strings(&spec["parallelTargetRoles"]);
    let targets = if parallel.is_empty() {
        vec![text(spec, "targetRole")]
    } else {
        parallel
    };
    differ(
        "target_role",
        list(front.get("target_role"), comma).join(", "),
        targets.join(", "),
    );
    for target in &targets {
        if casting.role(target).is_null() {
            report.errors.push(format!(
                "casting.json scene \"{name}\" names unknown role \"{target}\""
            ));
        }
    }
    if core.is_empty() {
        report
            .errors
            .push(format!("{file} must have non-empty skills_core"));
    }
    report
        .skills
        .extend(core.into_iter().chain(conditional).map(String::from));
}

fn routing(casting: &Casting, source: &str, report: &mut Report) {
    let routes = workflows::object_literal(source, "SKILL_ROUTING_V5").unwrap_or_default();
    for stage in STAGES {
        let wanted = &casting.0["scenes"][stage];
        let route = &routes[stage];
        if route.is_null() {
            report.errors.push(format!(
                "plan-build-review.ts SKILL_ROUTING_V5 missing stage \"{stage}\""
            ));
            continue;
        }
        for (key, field) in [("core", "skillsCore"), ("conditional", "skillsConditional")] {
            if strings(&route[key]) != strings(&wanted[field]) {
                report.errors.push(format!(
                    "plan-build-review.ts SKILL_ROUTING_V5.{stage}.{key} differs from casting.json"
                ));
            }
            report
                .skills
                .extend(strings(&route[key]).into_iter().map(String::from));
        }
    }
    let triggers = workflows::object_literal(source, "SKILL_TRIGGERS_V5").unwrap_or_default();
    for (skill, words) in entries(&casting.0["conditionalSkillTriggers"]) {
        if strings(&triggers[skill]) != strings(words) {
            report.errors.push(format!(
                "plan-build-review.ts SKILL_TRIGGERS_V5[\"{skill}\"] differs from casting.json"
            ));
        }
    }
}

/// The shared numbers of casting.json, by the key that the texts use, such as `small.reviewRounds`.
fn build_numbers(casting: &Casting, report: &mut Report) -> BTreeMap<String, u64> {
    let build = &casting.0["build"];
    let plain = CONSTANTS.map(|(key, _)| (key.to_string(), &build[key]));
    let by_depth = DEPTHS.into_iter().flat_map(|depth| {
        DEPTH_NUMBERS.map(|field| (format!("{depth}.{field}"), &build["depths"][depth][field]))
    });
    let mut numbers = BTreeMap::new();
    for (key, value) in plain.into_iter().chain(by_depth) {
        match value.as_u64() {
            Some(value) => drop(numbers.insert(key, value)),
            None => report
                .errors
                .push(format!("casting.json build is missing \"{key}\"")),
        }
    }
    let most = MAX_WORKERS as u64;
    if let Some(value) = numbers.get("maxWorkers").filter(|value| **value != most) {
        report.errors.push(format!(
            "casting.json build \"maxWorkers\" is {value}, the program allows {most}"
        ));
    }
    numbers
}

/// The workflow holds the same numbers.
fn workflow_numbers(numbers: &BTreeMap<String, u64>, source: &str, report: &mut Report) {
    let depths = workflows::object_literal(source, "DEPTH_DEFAULTS").unwrap_or_default();
    for (key, value) in numbers {
        let (name, found) = match key.split_once('.') {
            Some((depth, field)) => (
                "DEPTH_DEFAULTS",
                depths[depth][field].as_str().and_then(|v| v.parse().ok()),
            ),
            None => {
                let name = CONSTANTS.iter().find(|(k, _)| k == key).unwrap().1;
                (name, workflows::constant(source, name))
            }
        };
        match found {
            Some(found) if found == *value => {}
            Some(found) => report.errors.push(format!(
                "plan-build-review.ts {name} has {found} for \"{key}\", casting.json build has {value}"
            )),
            None => report.errors.push(format!(
                "plan-build-review.ts has no {name} for \"{key}\""
            )),
        }
    }
}

/// `BR-...` words in a text: the ids of the rules that the skill and the workflow share.
fn rule_ids(text: &str) -> BTreeSet<String> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .filter(|word| word.len() > 3 && word.starts_with("BR-"))
        .map(String::from)
        .collect()
}

/// SKILL.md and work.md give the shared numbers, and every rule of build-rules.md is in work.md and in a
/// test of the workflow.
fn shared_rules(root: &Path, numbers: &BTreeMap<String, u64>, report: &mut Report) {
    let read = |rel: &str| fs::read_to_string(root.join(rel)).unwrap_or_default();
    for file in ["SKILL.md", "scenes/work.md"] {
        let content = read(file);
        for (key, value) in numbers {
            let stated = workflows::stated(&content, key);
            if let Some(other) = stated.iter().find(|n| *n != value) {
                report.errors.push(format!(
                    "{file} states \"{key}\" as {other}, casting.json build has {value}"
                ));
            }
            // The lead works from work.md, so it has them all.
            if file == "scenes/work.md" && stated.is_empty() {
                report
                    .errors
                    .push(format!("{file} does not state \"{key}\""));
            }
        }
    }
    let table = read("references/build-rules.md");
    let rules: BTreeSet<String> = table
        .lines()
        .filter_map(|line| line.strip_prefix("| BR-"))
        .filter_map(|row| row.split('|').next())
        .map(|id| format!("BR-{}", id.trim()))
        .collect();
    if rules.is_empty() {
        report
            .errors
            .push("references/build-rules.md lists no rule".into());
        return;
    }
    let mut files = Vec::new();
    walk(root, &root.join("workflows").join("test"), &mut files);
    let tests: String = files
        .iter()
        .filter(|(_, relative)| relative.ends_with(".mjs"))
        .map(|(_, relative)| read(relative))
        .collect::<Vec<_>>()
        .join("\n");
    let places = [
        (
            rule_ids(&read("scenes/work.md")),
            "scenes/work.md does not name",
        ),
        (rule_ids(&tests), "no workflow test names"),
    ];
    for (named, missing) in places {
        for id in rules.difference(&named) {
            report.errors.push(format!("{missing} rule {id}"));
        }
        for id in named.difference(&rules) {
            report.errors.push(format!(
                "a shared text or test names {id}, which build-rules.md does not list"
            ));
        }
    }
}

fn workflow_files(
    casting: &Casting,
    numbers: &BTreeMap<String, u64>,
    main: &Path,
    folder: &Path,
    report: &mut Report,
) {
    let files: [(PathBuf, &str, &[u64]); 3] = [
        (main.to_path_buf(), "plan-build-review", &[8]),
        (folder.join("harness-audit.ts"), "harness-audit", &[3, 4, 5]),
        (
            folder.join("cast-drift-watch.ts"),
            "cast-drift-watch",
            &[1, 2, 3],
        ),
    ];
    let (words, families) = (family_words(casting), families(casting));
    for (file, name, wanted) in files {
        let source = match fs::read_to_string(&file) {
            Ok(source) => source,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                report
                    .errors
                    .push(format!("Missing workflow file: {}", file.display()));
                continue;
            }
            Err(e) => {
                report
                    .errors
                    .push(format!("cannot read workflow file {}: {e}", file.display()));
                continue;
            }
        };
        report.workflows += 1;
        for problem in workflows::forbidden(&source) {
            report.errors.push(format!("{name}.ts {problem}"));
        }
        let family = || families.iter().find(|f| source.contains(*f)).cloned();
        if let Some(found) = versioned_id(&source, &words).or_else(family) {
            report.errors.push(format!(
                "{name}.ts names a model: \"{found}\". Models belong in roles.yaml"
            ));
        }
        let (found, default) = workflows::versions(&source, name);
        for version in wanted {
            if !found.contains(version) {
                report.errors.push(format!(
                    "{name}.ts missing registered version {version} (found {found:?})"
                ));
            }
        }
        // A version added later must not need a new exe.
        let newest = found.iter().chain(wanted).max().copied();
        if default != newest {
            report.errors.push(format!(
                "{name}.ts default export must be version {}",
                newest.unwrap_or(0)
            ));
        }
        if name == "plan-build-review" {
            routing(casting, &source, report);
            workflow_numbers(numbers, &source, report);
        }
    }
}

fn skill_links(home: &Path, report: &mut Report) {
    let skills = home.join(".agents").join("skills");
    let links = install::link_dirs(home);
    let shown = |dir: &Path| {
        dir.strip_prefix(home)
            .unwrap_or(dir)
            .to_string_lossy()
            .replace('\\', "/")
    };
    for skill in &report.skills {
        let file = skills.join(skill).join("SKILL.md");
        let Ok(content) = fs::read_to_string(&file) else {
            report
                .errors
                .push(format!("Missing skill source: {}", file.display()));
            continue;
        };
        if front_matter(&content).is_some_and(|f| {
            f.get("disable-model-invocation")
                .is_some_and(|v| v == "true")
        }) {
            report.errors.push(format!(
                "Skill \"{skill}\" has disable-model-invocation: true and cannot be auto-attached"
            ));
            continue;
        }
        for dir in &links {
            let path = dir.join(skill);
            let linked = fs::read_to_string(path.join("SKILL.md"));
            if linked.is_ok_and(|linked| !drift::same_text(&linked, &content)) {
                report.warnings.push(format!(
                    "Skill \"{skill}\" in {} is a different copy, not a link to {}: remove it and run install",
                    path.display(),
                    skills.join(skill).display()
                ));
            }
            if !path.join("SKILL.md").exists() {
                report.errors.push(format!(
                    "Skill \"{skill}\" missing or broken in {} ({})",
                    shown(dir),
                    path.display()
                ));
            }
        }
    }
    let own = skills.join("agent-cast");
    for dir in &links {
        let entry = dir.join("agent-cast");
        if entry.exists() && own.exists() && !install::same_place(&entry, &own) {
            report.errors.push(format!(
                "agent-cast in {} is a separate copy, not a link: run install",
                shown(dir)
            ));
        }
    }
    for dir in links.iter().chain([&skills]) {
        if !dir.join("agent-cast").join("SKILL.md").exists() {
            report.errors.push(format!(
                "agent-cast missing in {} ({})",
                shown(dir),
                dir.display()
            ));
        }
    }
}

/// Default choices are checked against `--capabilities` if given; choices from roles.yaml always
/// against T3's own list, so that a retired model shows the line to edit.
fn models(args: &Args, paths: &Paths, casting: &Casting, report: &mut Report) {
    let live = catalog::from_t3(&paths.t3);
    let file = resolve::read_roles(None, paths, casting).unwrap_or_else(|message| {
        report.errors.push(message);
        RolesFile::default()
    });
    let given = match args.capabilities {
        Some(f) if !Path::new(f).exists() => Some(Err(format!("Capabilities file not found: {f}"))),
        Some(f) => Some(catalog::from_capabilities(Path::new(f))),
        None => None,
    };
    let own = match &given {
        Some(Ok(catalog)) => catalog,
        Some(Err(message)) => {
            report.errors.push(message.clone());
            report.errors.extend(file.errors);
            return;
        }
        None if live.empty_t3 => {
            report.errors.push(
                "No local T3 model list found, so the models are not checked: open T3 Code once, or pass --capabilities.".into(),
            );
            report.errors.extend(file.errors);
            // An empty worker_N line repeats `worker`, which is checked under its own name.
            for (name, line) in file.roles.iter().filter(|(_, l)| !l.fields.is_empty()) {
                let role = role::base_role(name, &file.roles, &live, casting);
                let checked =
                    role::resolve_line(name, &role, line, &live, casting, &mut report.warnings);
                report.errors.extend(checked.err());
            }
            return;
        }
        None => &live,
    };
    let roles = resolve::resolve_roles(casting, &file, own, &live);
    report
        .errors
        .extend(file.errors.iter().chain(&roles.errors).cloned());
    let working: BTreeMap<String, Target> = roles
        .resolved
        .iter()
        .chain(&roles.extra)
        .filter_map(|(name, r)| Some((name.clone(), r.as_ref().ok()?.clone())))
        .collect();
    report.warnings.extend(roles.warnings.clone());
    report.warnings.extend(warnings::independence(
        casting,
        &working,
        &roles.customised,
        &BTreeSet::new(),
        None,
    ));
    let show = |r: &Resolved| {
        r.as_ref().map_or("unresolved".into(), |t| {
            format!("{}/{}", t.provider, t.model)
        })
    };
    report.resolved = Some(
        roles
            .resolved
            .iter()
            .map(|(name, r)| (name.clone(), json!(show(r))))
            .collect(),
    );
}

pub fn command(args: &Args, paths: &Paths) -> i32 {
    let root = args.root.map_or(paths.root.clone(), PathBuf::from);
    let main = args.workflow.map_or(
        paths.workflows().join("plan-build-review.ts"),
        PathBuf::from,
    );
    let mut report = Report::default();
    match Casting::load(&root) {
        Err(message) => report.errors.push(message),
        Ok(casting) => {
            bundle(&root, &casting, &mut report);
            for name in SCENES {
                if casting.0["scenes"][name].is_null() {
                    report
                        .errors
                        .push(format!("casting.json missing scene \"{name}\""));
                } else {
                    scene(&root, &casting, name, &mut report);
                }
            }
            report.errors.extend(drift::installed(&root, paths));
            let numbers = build_numbers(&casting, &mut report);
            workflow_files(&casting, &numbers, &main, &paths.workflows(), &mut report);
            shared_rules(&root, &numbers, &mut report);
            skill_links(&paths.home, &mut report);
            models(args, paths, &casting, &mut report);
        }
    }
    let ok = report.errors.is_empty();
    let checked = report.resolved.as_ref().map_or(0, Map::len);
    let mut out = json!({
        "ok": ok,
        "scenesChecked": SCENES.len(),
        "workflowsChecked": report.workflows,
        "referencedSkillsCount": report.skills.len(),
        "capabilityTargetsChecked": checked,
        "roFingerprintLines": report.fingerprint_lines,
        "pyFiles": report.python_files,
        "warnings": report.warnings,
        "errors": report.errors,
    });
    if let Some(resolved) = report.resolved {
        out["resolved"] = Value::Object(resolved);
    }
    crate::print_json(&out);
    i32::from(!ok)
}
