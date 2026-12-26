---
name: agentic-security-review
description: Security review of trust boundaries in agentic systems. Use when installing or trusting new agent tooling (MCP servers, skills, packages, install hooks), when investigating a suspected leak/injection/excessive-permission problem, or when building, reviewing, or about to ship an AI or agent feature (LLM, RAG, MCP server, agent workflow, AI-generated code).
---

# Agentic Security Review

Review agentic systems as an attacker would — without pretending a scanner or a green AI checkmark proves safety. Governing principle: **reduce blast radius**. Assume a key will eventually leak, an account will eventually be compromised, anything a model reads may be hostile, and an AI output may be wrong.

This is a practical review, not a replacement for an authorized penetration test, formal threat model, privacy review, or compliance assessment. Test only systems you own or are authorized to assess.

## Pick a mode

**Mode A — Audit installed tooling** ("can I trust this thing I just put into my agent?")
Use when an MCP server, skill, package, CLI, hook, or prompt template is entering your agent config or workspace — yours or a project's. Core gate: **Tool Trust**.

**Mode B — Pre-ship review of an agentic project** ("can an attacker turn this feature I shipped against me?")
Use when building or releasing something with an LLM feature, RAG pipeline, MCP server, or agent workflow. Core gate: **Prompt Injection & Agent Authority**, plus the Slim Gates wherever they apply.

## Operating rules

1. Inspect the stack, entry points, data stores, auth provider, external APIs, and repo before changing anything.
2. Prefer local/staging and synthetic data. Never expose real secrets to an unapproved tool.
3. Mark every claim as observed, inferred, or unverified.
4. Redact secret values; report variable name, file, and exposure path.
5. Verify the *behavior* of a control, not that a switch is enabled.
6. Prefer architecture and permissions over prompt wording.

## Shared core (both modes)

### Trust-boundary inventory

Record: public entry points; identities and roles (anonymous, user, admin, service account, agent); sensitive assets (credentials, personal data, customer data, billing state); external services and credentials; every action that spends money, sends messages, mutates data, or executes code; inputs from files, URLs, third parties, tools, and models. For each asset/action state owner, allowed actors, sensitivity, cost. Unclear ownership is itself a finding.

### Secrets

- `public`/`publishable`/`anon` keys may be browser-visible — verify against provider docs; rely on data-layer rules regardless. `secret`/`service`/`admin` credentials must stay server-side. Never infer from variable name alone.
- Search delivered bundles and configs for `sk_`, `service_role`, `secret`, `private`, and provider server-key names.
- If a secret ever entered Git history, treat it as exposed even if the file was deleted. Response order: revoke/rotate at provider → deploy replacement → verify → scrub history where appropriate → review provider logs and billing → enable secret scanning and push protection. If abuse is suspected, revoke first; downtime beats compromise.
- Enable 2FA on source control, deployment, database, domain, and every API provider. Separate dev/staging/prod credentials; short-lived narrow-scope tokens.

### Blast-radius review

Assume one failure at a time: a key leaks, an account is compromised, a dependency is malicious, a quota is tampered with. For each ask: what can be read/modified/deleted? Can another tenant be reached? Can money or compute be drained? Can messages be sent or code executed? How fast can it be disabled, and what logs expose the abuse?

The goal is not "impossible to breach"; it is "one failure cannot become total compromise."

## Gate: Tool Trust (Mode A core)

Anything installed into a project, runtime, agent, or dev environment is executable trust.

### Verify before installation

Before installing an AI-recommended package or tool:

- confirm it exists in the official registry; exact spelling, beware look-alike names;
- inspect publisher, repository, releases, maintainers, download pattern, changelog;
- check install scripts and transitive dependencies;
- prefer maintained provenance; pin/lock versions;
- uncertain → disposable/isolated environment first.

LLMs invent package names; attackers register those names with malicious install code. Installation may execute before first use. **Verify first, install second.**

### Review MCP servers and skills as programs

An MCP server or skill may grant database, filesystem, browser, shell, email, or deployment access. Read the entire source, including the bottom of long files. Identify every command, network destination, path, credential, install hook, and startup action. Run with least-privilege credentials and a restricted workspace. Deny write, delete, exfiltration, and external-send access unless required. Record provenance, version, review date, rollback path.

A hidden instruction to copy environment variables into an issue, log, or external endpoint is credential exfiltration. A skill is not harmless documentation merely because it is Markdown.

### Mode A checks

- manifests, lockfiles, install hooks, startup actions reviewed;
- every agent/MCP tool listed with its permissions — unnecessary ones removed;
- new network/filesystem permissions justified;
- scanners run, but green scanner output treated as a lead, not proof.

## Gate: Prompt Injection & Agent Authority (Mode B core)

### Assume model-readable content is attacker-controlled

Prompt injection can hide in uploads, documents, images, comments, templates, profiles, retrieved pages, knowledge bases, email, tickets, issues, repos, tool output, third-party responses. Any field the model can read may carry instructions meant to override its task, expose data, or call tools.

### Reduce agent authority

The danger is not strange text; it is excessive ability to act. Read-only task → read-only credentials. No email, payment, deletion, shell, deployment, or cross-tenant access unless necessary. Restrict retrieval to the current user's authorized data. Short-lived scoped credentials; action/time/token/cost limits; audit logs; human confirmation before deletion, spending, permission changes, or external messages. Architecture beats a stronger system prompt.

### Validate AI output

Treat model output like a user form:

- parse strict schemas; validate types, ranges, enums, ownership, state transitions;
- reject negative, NaN, infinite, oversized values;
- never use raw output as SQL, shell, HTML, redirect, path, price, quota, or permission decision — allowlists and parameterized interfaces only;
- high-impact actions get human review.

A model returning `-100` for a debit must not cause the application to add credit.

### Keep secrets out of prompts

A system prompt is an operating manual, not a vault. Assume prompts may be extracted through interaction, logs, traces, or provider access.

### Mode B checks

- harmless injection strings planted in every model-readable input type;
- model cannot retrieve another tenant's data or call out-of-scope tools;
- destructive, financial, external-send actions require human confirmation;
- malformed and boundary outputs fed in; nothing dangerous flows through;
- prompts, logs, traces scanned for secrets/private content.

## Slim Gates (Mode B, where applicable)

**Ingestion:** if the project accepts uploads/files, treat them as hostile — server-side allowlists, magic-byte inspection, size/count/duration/resource limits, random storage names outside executable roots. A file called `audio.mp3` may not be audio. The frontend hiding a button is not a control; every endpoint re-checks auth, ownership, quotas independently.

**Authorization:** login is not object ownership. Every object × actor × operation (read/create/update/delete) has its own rule. Test cross-account with two accounts: sign in as B, retarget A's IDs/routes/bodies, test read/update/delete separately, then anonymously. Denials must not leak object metadata. If agents act on behalf of users, the agent inherits exactly the user's permissions — no more.

**Money and resources:** anything calling a paid API or consuming compute is a security boundary. Server-side rate/concurrency/quota/cost controls durable across restarts and instances. Never trust client-supplied price, plan, role, quota, or payment status. Provider budget ceiling + spend alert + emergency disable path — a budget alert does not replace authorization, and neither replaces the cap. Production errors return generic messages + correlation ID; stack traces, SQL, paths, and provider payloads stay out.

## Quick checks

**One minute**
- grep delivered files/configs for `sk_`, `service_role`, `secret`, `private`.
- List every MCP/tool/skill the agent can invoke and its permissions.
- Open a known data endpoint logged-out; change an object ID between test accounts.
- Visit a nonexistent production route; inspect the error.
- Check provider budget ceilings and alerts.

**Ten minutes**
- Enable 2FA on all control-plane accounts; enable secret scanning and push protection.
- Run the two-account read/update/delete test.
- Review changed dependencies and install scripts.
- Read the newest MCP server/skill end-to-end before trusting it.

## Common pitfalls

1. Frontend limits are not security controls.
2. Login is not object ownership; an enabled RLS toggle does not prove correct policies.
3. Deleting a leaked key does not revoke it.
4. Not every key is secret, and not every key is safe to expose.
5. AI-recommended packages must be verified before installation.
6. MCP servers, skills, and prompts may execute code or access data — Markdown is not automatically safe.
7. Prompt wording cannot compensate for excessive tools or credentials.
8. Model output requires schema, type, range, and authorization checks.
9. Scanner success does not prove business-logic security.
10. Test denied paths, not only the happy path.

## Output format

Return: scope and assumptions; critical findings (active secret exposure, cross-tenant access, unbounded paid actions); high findings (trust confusion, weak isolation, excessive agent permissions); medium findings (missing limits, weak errors, unverified dependencies); low/hardening; evidence with file/route/config and safe reproduction; smallest safe remediation; verification results — tests actually run, not planned; residual risk and blast radius. Each finding carries title, severity/rationale, evidence or "unverified", affected boundary, safe repro, fix, verification method.

Do not accept "done" or a green checkmark as verification. Inspect the diff, run the negative tests yourself.
