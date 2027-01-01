/**
 * Weekly (or manual) context- and token-bloat trend tracker across Claude Code, Codex, and Antigravity.
 *
 * Scans local session transcripts without calling any LLM, extracts period-windowed (7-day)
 * tool-call burst rates, output payload sizes, and deduplicated token usage for all three harnesses,
 * normalizes metrics per call/turn, and stores chronological history in `T3.store` under
 * `harness-audit/v3/history`.
 *
 * Manual run:
 *   agent-cast start harness-audit --key manual-1 --input-file input.json
 * with {"scheduledAt": "2026-12-02T09:00:00Z"} in input.json.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const { workflow, step, store, title, tags, every, Tick } = T3;

// ── Constants ──────────────────────────────────────────────────────────────────

const WINDOW_DAYS = 7;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 26;
const TOP_TOOLS_LIMIT = 8;

// ── Schemas ────────────────────────────────────────────────────────────────────

const ToolStat = Schema.Struct({
  tool: Schema.String,
  calls: Schema.Number,
  outKb: Schema.Number,
  avgOutChars: Schema.Number,
});

const TokenUsage = Schema.Struct({
  inputTokens: Schema.Number,
  cacheReadTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
  outputTokens: Schema.Number,
  totalTokens: Schema.Number,
});

const HarnessPeriodStats = Schema.Struct({
  activeSessions: Schema.Number,
  totalCalls: Schema.Number,
  toolTurns: Schema.Number,
  tokenTurns: Schema.Number,
  burstTurns3Plus: Schema.Number,
  burstPct: Schema.Number,
  totalOutMb: Schema.Number,
  avgOutCharsPerCall: Schema.Number,
  truncatedOutputEvents: Schema.Number,
  tokens: TokenUsage,
  avgTokensPerTurn: Schema.Number,
  topToolsByOutput: Schema.Array(ToolStat),
});

const AuditRecord = Schema.Struct({
  scheduledAt: Schema.String,
  windowDays: Schema.Number,
  windowStart: Schema.String,
  windowEnd: Schema.String,
  claudeCode: HarnessPeriodStats,
  codex: HarnessPeriodStats,
  antigravity: HarnessPeriodStats,
  codeModeInstalled: Schema.Boolean,
});

const HarnessDelta = Schema.Struct({
  avgOutCharsPerCallDelta: Schema.Number,
  avgTokensPerTurnDelta: Schema.Number,
  burstPctDelta: Schema.Number,
  totalTokensDelta: Schema.Number,
  outMbDelta: Schema.Number,
});

const TrendOutput = Schema.Struct({
  latest: AuditRecord,
  historyCount: Schema.Number,
  previousScheduledAt: Schema.NullOr(Schema.String),
  delta: Schema.NullOr(
    Schema.Struct({
      claudeCode: HarnessDelta,
      codex: HarnessDelta,
      antigravity: HarnessDelta,
    }),
  ),
});

type TokenUsageT = typeof TokenUsage.Type;
type HarnessPeriodStatsT = typeof HarnessPeriodStats.Type;
type AuditRecordT = typeof AuditRecord.Type;
type HarnessDeltaT = typeof HarnessDelta.Type;
type TrendOutputT = typeof TrendOutput.Type;

type TimeWindow = {
  startMs: number;
  endMs: number;
  startIso: string;
  endIso: string;
};

const historyEntry = store.entry("harness-audit/v3/history", Schema.Array(AuditRecord));

// ── Pure helpers ───────────────────────────────────────────────────────────────

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function asNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildTimeWindow(scheduledAt: string): TimeWindow {
  const parsedEnd = Date.parse(scheduledAt);
  const endMs = Number.isFinite(parsedEnd) ? parsedEnd : 0;
  const startMs = endMs - WINDOW_MS;
  return {
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}

function isWithinWindow(tsMs: number | null, window: TimeWindow): boolean {
  if (tsMs === null) return false;
  // Half-open interval (startMs, endMs] prevents double-counting events on adjacent weekly boundaries.
  return tsMs > window.startMs && tsMs <= window.endMs;
}

function safePayloadLength(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value).length;
  } catch {
    return String(value).length;
  }
}

function canonicalTimestampKey(ts: string): string {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? String(parsed) : ts;
}

function compareScheduledAt(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  return a.localeCompare(b);
}

function upsertChronologicalHistory(
  existing: readonly AuditRecordT[],
  record: AuditRecordT,
  maxEntries: number,
): { history: AuditRecordT[]; previous: AuditRecordT | undefined } {
  const byInstant = new Map<string, AuditRecordT>();
  for (const item of existing) {
    byInstant.set(canonicalTimestampKey(item.scheduledAt), item);
  }
  const targetKey = canonicalTimestampKey(record.scheduledAt);
  byInstant.set(targetKey, record);

  const sorted = [...byInstant.values()].sort((a, b) => compareScheduledAt(a.scheduledAt, b.scheduledAt));
  const trimmed = sorted.slice(-maxEntries);
  const idx = trimmed.findIndex((item) => canonicalTimestampKey(item.scheduledAt) === targetKey);
  const previous = idx > 0 ? trimmed[idx - 1] : undefined;
  return { history: trimmed, previous };
}

type HarnessAccumulator = {
  activeSessions: number;
  toolCounts: Map<string, number>;
  toolOutChars: Map<string, number>;
  toolTurns: number;
  burstTurns3Plus: number;
  currentTurnCalls: number;
  tokenTurns: number;
  truncatedOutputEvents: number;
  tokens: TokenUsageT;
  markSessionActive: () => void;
  recordCall: (toolName: string) => void;
  recordOutput: (toolName: string, chars: number) => void;
  recordTruncatedOutput: () => void;
  recordTokens: (usage: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    totalTokens?: number;
  }) => void;
  flushTurn: () => void;
  finalize: () => HarnessPeriodStatsT;
};

function createHarnessAccumulator(): HarnessAccumulator {
  const toolCounts = new Map<string, number>();
  const toolOutChars = new Map<string, number>();
  const tokens: TokenUsageT = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  const acc: HarnessAccumulator = {
    activeSessions: 0,
    toolCounts,
    toolOutChars,
    toolTurns: 0,
    burstTurns3Plus: 0,
    currentTurnCalls: 0,
    tokenTurns: 0,
    truncatedOutputEvents: 0,
    tokens,
    markSessionActive() {
      acc.activeSessions += 1;
    },
    recordCall(toolName: string) {
      const name = toolName || "unknown";
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
      acc.currentTurnCalls += 1;
    },
    recordOutput(toolName: string, chars: number) {
      if (chars <= 0) return;
      const name = toolName || "unknown";
      toolOutChars.set(name, (toolOutChars.get(name) ?? 0) + chars);
    },
    recordTruncatedOutput() {
      acc.truncatedOutputEvents += 1;
    },
    recordTokens(usage) {
      const input = asNonNegNumber(usage.inputTokens);
      const cacheRead = asNonNegNumber(usage.cacheReadTokens);
      const cacheWrite = asNonNegNumber(usage.cacheWriteTokens);
      const output = asNonNegNumber(usage.outputTokens);
      const computed = input + cacheRead + cacheWrite + output;
      const total = usage.totalTokens !== undefined ? asNonNegNumber(usage.totalTokens) : computed;
      if (total <= 0) return;
      tokens.inputTokens += input;
      tokens.cacheReadTokens += cacheRead;
      tokens.cacheWriteTokens += cacheWrite;
      tokens.outputTokens += output;
      tokens.totalTokens += total;
      acc.tokenTurns += 1;
    },
    flushTurn() {
      if (acc.currentTurnCalls > 0) {
        acc.toolTurns += 1;
        if (acc.currentTurnCalls >= 3) acc.burstTurns3Plus += 1;
        acc.currentTurnCalls = 0;
      }
    },
    finalize(): HarnessPeriodStatsT {
      let totalCalls = 0;
      for (const count of toolCounts.values()) totalCalls += count;
      let totalOutChars = 0;
      for (const chars of toolOutChars.values()) totalOutChars += chars;

      const topToolsByOutput = [...toolOutChars.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, TOP_TOOLS_LIMIT)
        .map(([tool, outChars]) => {
          const calls = toolCounts.get(tool) ?? 0;
          return {
            tool,
            calls,
            outKb: roundTo(outChars / 1024, 1),
            avgOutChars: Math.round(outChars / Math.max(1, calls)),
          };
        });

      return {
        activeSessions: acc.activeSessions,
        totalCalls,
        toolTurns: acc.toolTurns,
        tokenTurns: acc.tokenTurns,
        burstTurns3Plus: acc.burstTurns3Plus,
        burstPct: acc.toolTurns > 0 ? roundTo((100 * acc.burstTurns3Plus) / acc.toolTurns, 1) : 0,
        totalOutMb: roundTo(totalOutChars / 1e6, 2),
        avgOutCharsPerCall: totalCalls > 0 ? Math.round(totalOutChars / totalCalls) : 0,
        truncatedOutputEvents: acc.truncatedOutputEvents,
        tokens: { ...tokens },
        avgTokensPerTurn: acc.tokenTurns > 0 ? Math.round(tokens.totalTokens / acc.tokenTurns) : 0,
        topToolsByOutput,
      };
    },
  };
  return acc;
}

function computeHarnessDelta(current: HarnessPeriodStatsT, previous: HarnessPeriodStatsT): HarnessDeltaT {
  return {
    avgOutCharsPerCallDelta: current.avgOutCharsPerCall - previous.avgOutCharsPerCall,
    avgTokensPerTurnDelta: current.avgTokensPerTurn - previous.avgTokensPerTurn,
    burstPctDelta: roundTo(current.burstPct - previous.burstPct, 1),
    totalTokensDelta: current.tokens.totalTokens - previous.tokens.totalTokens,
    outMbDelta: roundTo(current.totalOutMb - previous.totalOutMb, 2),
  };
}

// ── File & JSONL Scanners (only called inside `step(...)`) ─────────────────────

async function collectFiles(rootDir: string, predicate: (fileName: string) => boolean): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      const fullPath = path.join(dir, d.name);
      if (d.isDirectory()) {
        stack.push(fullPath);
      } else if (d.isFile() && predicate(d.name)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

async function forEachJsonLine(
  filePath: string,
  onEvent: (event: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          onEvent(parsed as Record<string, unknown>);
        }
      } catch {
        continue;
      }
    }
  } catch {
    // Skip unreadable or rotating transcript files gracefully.
  }
}

async function scanClaudeCode(homeDir: string, window: TimeWindow): Promise<HarnessPeriodStatsT> {
  const root = path.join(homeDir, ".claude", "projects");
  const files = await collectFiles(root, (name) => name.endsWith(".jsonl"));
  const acc = createHarnessAccumulator();

  for (const filePath of files) {
    const callIdToTool = new Map<string, string>();
    const usageByMessageId = new Map<
      string,
      {
        inputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        outputTokens: number;
      }
    >();
    let anonymousMsgSeq = 0;
    let sessionHadWindowActivity = false;

    await forEachJsonLine(filePath, (ev) => {
      const tsMs = parseTimestampMs(ev.timestamp);
      const inWindow = isWithinWindow(tsMs, window);
      const etype = ev.type;
      const msg = ev.message as Record<string, unknown> | undefined;
      const content = msg?.content;

      if (etype === "user") {
        let isToolResult = false;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_result") {
              isToolResult = true;
              if (inWindow) {
                const rec = block as Record<string, unknown>;
                const tid = typeof rec.tool_use_id === "string" ? rec.tool_use_id : "";
                const toolName = callIdToTool.get(tid);
                if (toolName) {
                  sessionHadWindowActivity = true;
                  acc.recordOutput(toolName, safePayloadLength(rec.content));
                }
              }
            }
          }
        }
        if (!isToolResult) acc.flushTurn();
      } else if (etype === "assistant") {
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use") {
              const rec = block as Record<string, unknown>;
              const name = typeof rec.name === "string" ? rec.name : "unknown";
              if (typeof rec.id === "string") callIdToTool.set(rec.id, name);
              if (inWindow) {
                sessionHadWindowActivity = true;
                acc.recordCall(name);
              }
            }
          }
        }
        const usage = msg?.usage as Record<string, unknown> | undefined;
        if (inWindow && usage && typeof usage === "object") {
          sessionHadWindowActivity = true;
          const msgId =
            typeof msg?.id === "string" && msg.id
              ? msg.id
              : `anon_${(anonymousMsgSeq += 1)}`;
          usageByMessageId.set(msgId, {
            inputTokens: asNonNegNumber(usage.input_tokens),
            cacheReadTokens: asNonNegNumber(usage.cache_read_input_tokens),
            cacheWriteTokens: asNonNegNumber(usage.cache_creation_input_tokens),
            outputTokens: asNonNegNumber(usage.output_tokens),
          });
        }
      }
    });

    acc.flushTurn();
    for (const usage of usageByMessageId.values()) {
      acc.recordTokens(usage);
    }
    if (sessionHadWindowActivity) acc.markSessionActive();
  }

  return acc.finalize();
}

async function scanCodex(homeDir: string, window: TimeWindow): Promise<HarnessPeriodStatsT> {
  const [active, archived] = await Promise.all([
    collectFiles(path.join(homeDir, ".codex", "sessions"), (name) => name.endsWith(".jsonl")),
    collectFiles(path.join(homeDir, ".codex", "archived_sessions"), (name) => name.endsWith(".jsonl")),
  ]);
  const files = [...active, ...archived];
  const acc = createHarnessAccumulator();

  for (const filePath of files) {
    const callIdToTool = new Map<string, string>();
    let prevTotals: {
      input: number;
      cachedInput: number;
      cacheWrite: number;
      output: number;
      total: number;
    } | null = null;
    let sessionHadWindowActivity = false;

    await forEachJsonLine(filePath, (ev) => {
      const tsMs = parseTimestampMs(ev.timestamp);
      const inWindow = isWithinWindow(tsMs, window);
      const etype = ev.type;
      const payload = ev.payload as Record<string, unknown> | undefined;
      const ptype = payload?.type;

      if (etype === "event_msg" && ptype === "user_message") {
        acc.flushTurn();
      } else if (etype === "event_msg" && ptype === "token_count") {
        const info = payload?.info as Record<string, unknown> | undefined;
        const tot = info?.total_token_usage as Record<string, unknown> | undefined;
        if (tot && typeof tot === "object") {
          const cur = {
            input: asNonNegNumber(tot.input_tokens),
            cachedInput: asNonNegNumber(tot.cached_input_tokens),
            cacheWrite: asNonNegNumber(tot.cache_write_input_tokens),
            output: asNonNegNumber(tot.output_tokens),
            total: asNonNegNumber(tot.total_tokens),
          };
          const deltaTotal = prevTotals ? Math.max(0, cur.total - prevTotals.total) : cur.total;
          if (deltaTotal > 0 && inWindow) {
            sessionHadWindowActivity = true;
            const deltaInput = prevTotals ? Math.max(0, cur.input - prevTotals.input) : cur.input;
            const deltaCached = prevTotals ? Math.max(0, cur.cachedInput - prevTotals.cachedInput) : cur.cachedInput;
            const deltaWrite = prevTotals ? Math.max(0, cur.cacheWrite - prevTotals.cacheWrite) : cur.cacheWrite;
            const deltaOutput = prevTotals ? Math.max(0, cur.output - prevTotals.output) : cur.output;
            // Codex `input_tokens` includes `cached_input_tokens`; keep `totalTokens` faithful to Codex's `total_tokens`.
            const nonCachedInput = Math.max(0, deltaInput - deltaCached);
            acc.recordTokens({
              inputTokens: nonCachedInput,
              cacheReadTokens: deltaCached,
              cacheWriteTokens: deltaWrite,
              outputTokens: deltaOutput,
              totalTokens: deltaTotal,
            });
          }
          if (!prevTotals || cur.total >= prevTotals.total) {
            prevTotals = cur;
          }
        }
      } else if (etype === "response_item" && (ptype === "function_call" || ptype === "custom_tool_call")) {
        const name = typeof payload?.name === "string" ? payload.name : "unknown";
        if (typeof payload?.call_id === "string") callIdToTool.set(payload.call_id, name);
        if (inWindow) {
          sessionHadWindowActivity = true;
          acc.recordCall(name);
        }
      } else if (
        etype === "response_item" &&
        (ptype === "function_call_output" || ptype === "custom_tool_call_output")
      ) {
        if (inWindow) {
          const cid = typeof payload?.call_id === "string" ? payload.call_id : "";
          const toolName = callIdToTool.get(cid);
          if (toolName) {
            sessionHadWindowActivity = true;
            acc.recordOutput(toolName, safePayloadLength(payload?.output));
          }
        }
      }
    });

    acc.flushTurn();
    if (sessionHadWindowActivity) acc.markSessionActive();
  }

  return acc.finalize();
}

async function scanAntigravity(homeDir: string, window: TimeWindow): Promise<HarnessPeriodStatsT> {
  // HARNESS_AUDIT_HOME moves everything, T3's own folder too.
  const t3Home = (!process.env.HARNESS_AUDIT_HOME?.trim() && process.env.T3CODE_HOME?.trim()) || path.join(homeDir, ".t3");
  const root = path.join(t3Home, "userdata", "providers", "antigravity");
  const files = await collectFiles(root, (name) => name === "transcript.jsonl");
  const acc = createHarnessAccumulator();

  for (const filePath of files) {
    const pendingToolNames: string[] = [];
    const seenPlannerEvents = new Set<string>();
    const usageByEventKey = new Map<
      string,
      {
        inputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        outputTokens: number;
      }
    >();
    let anonymousSeq = 0;
    let sessionHadWindowActivity = false;

    await forEachJsonLine(filePath, (ev) => {
      const tsMs = parseTimestampMs(ev.created_at);
      const inWindow = isWithinWindow(tsMs, window);
      const etype = ev.type;

      if (etype === "USER_INPUT") {
        acc.flushTurn();
        pendingToolNames.length = 0;
      } else if (etype === "PLANNER_RESPONSE") {
        const eventKey =
          typeof ev.step_index === "number"
            ? `step:${ev.step_index}`
            : typeof ev.id === "string" && ev.id
              ? `id:${ev.id}`
              : `anon:${(anonymousSeq += 1)}`;
        const isDuplicateEvent = seenPlannerEvents.has(eventKey);
        seenPlannerEvents.add(eventKey);

        if (inWindow) {
          const inputTokens = asNonNegNumber(ev.input_tokens);
          const cacheReadTokens = asNonNegNumber(ev.cache_read_tokens);
          const outputTokens = asNonNegNumber(ev.output_tokens);
          if (inputTokens + cacheReadTokens + outputTokens > 0) {
            sessionHadWindowActivity = true;
            usageByEventKey.set(eventKey, {
              inputTokens,
              cacheReadTokens,
              cacheWriteTokens: 0,
              outputTokens,
            });
          }
        }
        if (!isDuplicateEvent && Array.isArray(ev.tool_calls)) {
          for (const tc of ev.tool_calls) {
            if (tc && typeof tc === "object") {
              const name =
                typeof (tc as Record<string, unknown>).name === "string"
                  ? ((tc as Record<string, unknown>).name as string)
                  : "unknown";
              pendingToolNames.push(name);
              if (inWindow) {
                sessionHadWindowActivity = true;
                acc.recordCall(name);
              }
            }
          }
        }
      } else if (etype === "GENERIC") {
        const matchedTool = pendingToolNames.shift() ?? "tool_response";
        if (inWindow) {
          sessionHadWindowActivity = true;
          acc.recordOutput(matchedTool, safePayloadLength(ev.content));
          const hasTruncatedFields =
            (Array.isArray(ev.truncated_fields) && ev.truncated_fields.length > 0) ||
            ev.truncated === true;
          if (hasTruncatedFields) {
            acc.recordTruncatedOutput();
          }
        }
      }
    });

    acc.flushTurn();
    for (const usage of usageByEventKey.values()) {
      acc.recordTokens(usage);
    }
    if (sessionHadWindowActivity) acc.markSessionActive();
  }

  return acc.finalize();
}

async function scanAllHarnesses(scheduledAt: string): Promise<AuditRecordT> {
  const homeDir = process.env.HARNESS_AUDIT_HOME?.trim() || os.homedir();
  const window = buildTimeWindow(scheduledAt);
  const [claudeCode, codex, antigravity] = await Promise.all([
    scanClaudeCode(homeDir, window),
    scanCodex(homeDir, window),
    scanAntigravity(homeDir, window),
  ]);

  let codeModeInstalled = false;
  try {
    codeModeInstalled = fs
      .statSync(path.join(homeDir, ".agents", "skills", "code-mode", "scripts", "cm.py"))
      .isFile();
  } catch {
    codeModeInstalled = false;
  }

  return {
    scheduledAt,
    windowDays: WINDOW_DAYS,
    windowStart: window.startIso,
    windowEnd: window.endIso,
    claudeCode,
    codex,
    antigravity,
    codeModeInstalled,
  };
}

// ── Workflow Definitions ───────────────────────────────────────────────────────

// v3: kept registered unchanged so historical/in-flight v3 runs and store history stay intact.
workflow(
  "harness-audit",
  {
    version: 3,
    payload: Tick,
    returns: TrendOutput,
    triggers: [],
  },
  Effect.fn(function* (tick) {
    const dayLabel = tick.scheduledAt.slice(0, 10);
    yield* title(`Harness Audit ${dayLabel}`);
    yield* tags(["harness-audit", "code-mode"]);

    const record = yield* step(
      "scan-harnesses",
      { returns: AuditRecord },
      Effect.promise(() => scanAllHarnesses(tick.scheduledAt)),
    );

    const trend = yield* step(
      "record-trend",
      { returns: TrendOutput },
      Effect.gen(function* () {
        let previous: AuditRecordT | undefined;
        const updated = yield* historyEntry.update((current) => {
          const existing = Option.isSome(current) ? current.value : [];
          const res = upsertChronologicalHistory(existing, record, MAX_HISTORY_ENTRIES);
          previous = res.previous;
          return res.history;
        });

        const history = Option.isSome(updated) ? updated.value : [record];
        const result: TrendOutputT = {
          latest: record,
          historyCount: history.length,
          previousScheduledAt: previous ? previous.scheduledAt : null,
          delta: previous
            ? {
                claudeCode: computeHarnessDelta(record.claudeCode, previous.claudeCode),
                codex: computeHarnessDelta(record.codex, previous.codex),
                antigravity: computeHarnessDelta(record.antigravity, previous.antigravity),
              }
            : null,
        };
        return result;
      }),
    );

    return trend;
  }),
);

// ── v4: Separate Input/Output Token & Cache-Hit Telemetry ──────────────────────

const HarnessEfficiencyStatsV4 = Schema.Struct({
  ...HarnessPeriodStats.fields,
  // Uncached input only (inputTokens + cacheWriteTokens) per turn; cache reads are excluded, see cacheReadHitPct.
  avgInputTokensPerTurn: Schema.Number,
  avgOutputTokensPerTurn: Schema.Number,
  cacheReadHitPct: Schema.Number,
  outputSharePct: Schema.Number,
});

const AuditRecordV4 = Schema.Struct({
  scheduledAt: Schema.String,
  windowDays: Schema.Number,
  windowStart: Schema.String,
  windowEnd: Schema.String,
  claudeCode: HarnessEfficiencyStatsV4,
  codex: HarnessEfficiencyStatsV4,
  antigravity: HarnessEfficiencyStatsV4,
  codeModeInstalled: Schema.Boolean,
});

const HarnessDeltaV4 = Schema.Struct({
  ...HarnessDelta.fields,
  cacheReadHitPctDelta: Schema.Number,
  avgInputTokensPerTurnDelta: Schema.Number,
  avgOutputTokensPerTurnDelta: Schema.Number,
});

const TrendOutputV4 = Schema.Struct({
  latest: AuditRecordV4,
  historyCount: Schema.Number,
  previousScheduledAt: Schema.NullOr(Schema.String),
  delta: Schema.NullOr(
    Schema.Struct({
      claudeCode: HarnessDeltaV4,
      codex: HarnessDeltaV4,
      antigravity: HarnessDeltaV4,
    }),
  ),
});

type HarnessEfficiencyStatsV4T = typeof HarnessEfficiencyStatsV4.Type;
type AuditRecordV4T = typeof AuditRecordV4.Type;
type HarnessDeltaV4T = typeof HarnessDeltaV4.Type;
type TrendOutputV4T = typeof TrendOutputV4.Type;

const historyEntryV4 = store.entry("harness-audit/v4/history", Schema.Array(AuditRecordV4));

function enrichEfficiency(stats: HarnessPeriodStatsT): HarnessEfficiencyStatsV4T {
  const turns = Math.max(1, stats.tokenTurns);
  const uncachedInput = stats.tokens.inputTokens + stats.tokens.cacheWriteTokens;
  const totalPromptTokens = uncachedInput + stats.tokens.cacheReadTokens;
  const totalTokens = Math.max(1, stats.tokens.totalTokens);
  return {
    ...stats,
    avgInputTokensPerTurn: stats.tokenTurns > 0 ? Math.round(uncachedInput / turns) : 0,
    avgOutputTokensPerTurn: stats.tokenTurns > 0 ? Math.round(stats.tokens.outputTokens / turns) : 0,
    cacheReadHitPct: totalPromptTokens > 0 ? roundTo((stats.tokens.cacheReadTokens / totalPromptTokens) * 100, 2) : 0,
    outputSharePct: stats.tokens.totalTokens > 0 ? roundTo((stats.tokens.outputTokens / totalTokens) * 100, 2) : 0,
  };
}

function upsertChronologicalHistoryV4(
  existing: readonly AuditRecordV4T[],
  record: AuditRecordV4T,
  maxEntries: number,
): { history: AuditRecordV4T[]; previous: AuditRecordV4T | undefined } {
  const byInstant = new Map<string, AuditRecordV4T>();
  for (const item of existing) {
    byInstant.set(canonicalTimestampKey(item.scheduledAt), item);
  }
  const targetKey = canonicalTimestampKey(record.scheduledAt);
  byInstant.set(targetKey, record);

  const sorted = [...byInstant.values()].sort((a, b) => compareScheduledAt(a.scheduledAt, b.scheduledAt));
  const trimmed = sorted.slice(-maxEntries);
  const idx = trimmed.findIndex((item) => canonicalTimestampKey(item.scheduledAt) === targetKey);
  const previous = idx > 0 ? trimmed[idx - 1] : undefined;
  return { history: trimmed, previous };
}

function computeHarnessDeltaV4(
  current: HarnessEfficiencyStatsV4T,
  previous: HarnessEfficiencyStatsV4T,
): HarnessDeltaV4T {
  return {
    avgOutCharsPerCallDelta: roundTo(current.avgOutCharsPerCall - previous.avgOutCharsPerCall, 1),
    avgTokensPerTurnDelta: current.avgTokensPerTurn - previous.avgTokensPerTurn,
    burstPctDelta: roundTo(current.burstPct - previous.burstPct, 1),
    totalTokensDelta: current.tokens.totalTokens - previous.tokens.totalTokens,
    outMbDelta: roundTo(current.totalOutMb - previous.totalOutMb, 2),
    cacheReadHitPctDelta: roundTo(current.cacheReadHitPct - previous.cacheReadHitPct, 2),
    avgInputTokensPerTurnDelta: current.avgInputTokensPerTurn - previous.avgInputTokensPerTurn,
    avgOutputTokensPerTurnDelta: current.avgOutputTokensPerTurn - previous.avgOutputTokensPerTurn,
  };
}

// v4: kept registered unchanged so historical/in-flight v4 runs and store history stay intact.
workflow(
  "harness-audit",
  {
    version: 4,
    payload: Tick,
    returns: TrendOutputV4,
    triggers: [],
  },
  Effect.fn(function* (tick) {
    const dayLabel = tick.scheduledAt.slice(0, 10);
    yield* title(`Harness Audit ${dayLabel}`);
    yield* tags(["harness-audit", "code-mode", "v4"]);

    const record = yield* step(
      "scan-harnesses",
      { returns: AuditRecordV4 },
      Effect.promise(async () => {
        const raw = await scanAllHarnesses(tick.scheduledAt);
        return {
          scheduledAt: raw.scheduledAt,
          windowDays: raw.windowDays,
          windowStart: raw.windowStart,
          windowEnd: raw.windowEnd,
          claudeCode: enrichEfficiency(raw.claudeCode),
          codex: enrichEfficiency(raw.codex),
          antigravity: enrichEfficiency(raw.antigravity),
          codeModeInstalled: raw.codeModeInstalled,
        };
      }),
    );

    const trend = yield* step(
      "record-trend",
      { returns: TrendOutputV4 },
      Effect.gen(function* () {
        let previous: AuditRecordV4T | undefined;
        const updated = yield* historyEntryV4.update((current) => {
          const existing = Option.isSome(current) ? current.value : [];
          const res = upsertChronologicalHistoryV4(existing, record, MAX_HISTORY_ENTRIES);
          previous = res.previous;
          return res.history;
        });

        const history = Option.isSome(updated) ? updated.value : [record];
        const result: TrendOutputV4T = {
          latest: record,
          historyCount: history.length,
          previousScheduledAt: previous ? previous.scheduledAt : null,
          delta: previous
            ? {
                claudeCode: computeHarnessDeltaV4(record.claudeCode, previous.claudeCode),
                codex: computeHarnessDeltaV4(record.codex, previous.codex),
                antigravity: computeHarnessDeltaV4(record.antigravity, previous.antigravity),
              }
            : null,
        };
        return result;
      }),
    );

    return trend;
  }),
);

// ── v5: Explicit Uncached Input vs Total Prompt Telemetry ──────────────────────

const HarnessEfficiencyStatsV5 = Schema.Struct({
  ...HarnessPeriodStats.fields,
  avgUncachedInputTokensPerTurn: Schema.Number,
  avgTotalPromptTokensPerTurn: Schema.Number,
  avgOutputTokensPerTurn: Schema.Number,
  cacheReadHitPct: Schema.Number,
  outputSharePct: Schema.Number,
});

const AuditRecordV5 = Schema.Struct({
  scheduledAt: Schema.String,
  windowDays: Schema.Number,
  windowStart: Schema.String,
  windowEnd: Schema.String,
  claudeCode: HarnessEfficiencyStatsV5,
  codex: HarnessEfficiencyStatsV5,
  antigravity: HarnessEfficiencyStatsV5,
  codeModeInstalled: Schema.Boolean,
});

const HarnessDeltaV5 = Schema.Struct({
  ...HarnessDelta.fields,
  cacheReadHitPctDelta: Schema.Number,
  avgUncachedInputTokensPerTurnDelta: Schema.Number,
  avgTotalPromptTokensPerTurnDelta: Schema.Number,
  avgOutputTokensPerTurnDelta: Schema.Number,
});

const TrendOutputV5 = Schema.Struct({
  latest: AuditRecordV5,
  historyCount: Schema.Number,
  previousScheduledAt: Schema.NullOr(Schema.String),
  delta: Schema.NullOr(
    Schema.Struct({
      claudeCode: HarnessDeltaV5,
      codex: HarnessDeltaV5,
      antigravity: HarnessDeltaV5,
    }),
  ),
});

type HarnessEfficiencyStatsV5T = typeof HarnessEfficiencyStatsV5.Type;
type AuditRecordV5T = typeof AuditRecordV5.Type;
type HarnessDeltaV5T = typeof HarnessDeltaV5.Type;
type TrendOutputV5T = typeof TrendOutputV5.Type;

const historyEntryV5 = store.entry("harness-audit/v5/history", Schema.Array(AuditRecordV5));

function enrichEfficiencyV5(stats: HarnessPeriodStatsT): HarnessEfficiencyStatsV5T {
  const turns = Math.max(1, stats.tokenTurns);
  const uncachedInput = stats.tokens.inputTokens + stats.tokens.cacheWriteTokens;
  const totalPromptTokens = uncachedInput + stats.tokens.cacheReadTokens;
  const totalTokens = Math.max(1, stats.tokens.totalTokens);
  return {
    ...stats,
    avgUncachedInputTokensPerTurn: stats.tokenTurns > 0 ? Math.round(uncachedInput / turns) : 0,
    avgTotalPromptTokensPerTurn: stats.tokenTurns > 0 ? Math.round(totalPromptTokens / turns) : 0,
    avgOutputTokensPerTurn: stats.tokenTurns > 0 ? Math.round(stats.tokens.outputTokens / turns) : 0,
    cacheReadHitPct: totalPromptTokens > 0 ? roundTo((stats.tokens.cacheReadTokens / totalPromptTokens) * 100, 2) : 0,
    outputSharePct: stats.tokens.totalTokens > 0 ? roundTo((stats.tokens.outputTokens / totalTokens) * 100, 2) : 0,
  };
}

function upsertChronologicalHistoryV5(
  existing: readonly AuditRecordV5T[],
  record: AuditRecordV5T,
  maxEntries: number,
): { history: AuditRecordV5T[]; previous: AuditRecordV5T | undefined } {
  const byInstant = new Map<string, AuditRecordV5T>();
  for (const item of existing) {
    byInstant.set(canonicalTimestampKey(item.scheduledAt), item);
  }
  const targetKey = canonicalTimestampKey(record.scheduledAt);
  byInstant.set(targetKey, record);

  const sorted = [...byInstant.values()].sort((a, b) => compareScheduledAt(a.scheduledAt, b.scheduledAt));
  const trimmed = sorted.slice(-maxEntries);
  const idx = trimmed.findIndex((item) => canonicalTimestampKey(item.scheduledAt) === targetKey);
  const previous = idx > 0 ? trimmed[idx - 1] : undefined;
  return { history: trimmed, previous };
}

function computeHarnessDeltaV5(
  current: HarnessEfficiencyStatsV5T,
  previous: HarnessEfficiencyStatsV5T,
): HarnessDeltaV5T {
  return {
    avgOutCharsPerCallDelta: roundTo(current.avgOutCharsPerCall - previous.avgOutCharsPerCall, 1),
    avgTokensPerTurnDelta: current.avgTokensPerTurn - previous.avgTokensPerTurn,
    burstPctDelta: roundTo(current.burstPct - previous.burstPct, 1),
    totalTokensDelta: current.tokens.totalTokens - previous.tokens.totalTokens,
    outMbDelta: roundTo(current.totalOutMb - previous.totalOutMb, 2),
    cacheReadHitPctDelta: roundTo(current.cacheReadHitPct - previous.cacheReadHitPct, 2),
    avgUncachedInputTokensPerTurnDelta: current.avgUncachedInputTokensPerTurn - previous.avgUncachedInputTokensPerTurn,
    avgTotalPromptTokensPerTurnDelta: current.avgTotalPromptTokensPerTurn - previous.avgTotalPromptTokensPerTurn,
    avgOutputTokensPerTurnDelta: current.avgOutputTokensPerTurn - previous.avgOutputTokensPerTurn,
  };
}

export default workflow(
  "harness-audit",
  {
    version: 5,
    payload: Tick,
    returns: TrendOutputV5,
    triggers: [every("7 days")],
  },
  Effect.fn(function* (tick) {
    const dayLabel = tick.scheduledAt.slice(0, 10);
    yield* title(`Harness Audit ${dayLabel}`);
    yield* tags(["harness-audit", "code-mode", "v5"]);

    const record = yield* step(
      "scan-harnesses",
      { returns: AuditRecordV5 },
      Effect.promise(async () => {
        const raw = await scanAllHarnesses(tick.scheduledAt);
        return {
          scheduledAt: raw.scheduledAt,
          windowDays: raw.windowDays,
          windowStart: raw.windowStart,
          windowEnd: raw.windowEnd,
          claudeCode: enrichEfficiencyV5(raw.claudeCode),
          codex: enrichEfficiencyV5(raw.codex),
          antigravity: enrichEfficiencyV5(raw.antigravity),
          codeModeInstalled: raw.codeModeInstalled,
        };
      }),
    );

    const trend = yield* step(
      "record-trend",
      { returns: TrendOutputV5 },
      Effect.gen(function* () {
        let previous: AuditRecordV5T | undefined;
        const updated = yield* historyEntryV5.update((current) => {
          const existing = Option.isSome(current) ? current.value : [];
          const res = upsertChronologicalHistoryV5(existing, record, MAX_HISTORY_ENTRIES);
          previous = res.previous;
          return res.history;
        });

        const history = Option.isSome(updated) ? updated.value : [record];
        const result: TrendOutputV5T = {
          latest: record,
          historyCount: history.length,
          previousScheduledAt: previous ? previous.scheduledAt : null,
          delta: previous
            ? {
                claudeCode: computeHarnessDeltaV5(record.claudeCode, previous.claudeCode),
                codex: computeHarnessDeltaV5(record.codex, previous.codex),
                antigravity: computeHarnessDeltaV5(record.antigravity, previous.antigravity),
              }
            : null,
        };
        return result;
      }),
    );

    return trend;
  }),
);
