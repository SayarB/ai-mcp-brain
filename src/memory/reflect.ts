/**
 * Session reflection: after threads end, a nightly pass reads each recorded transcript, asks a
 * model for the durable memories in it, stages them into the pending queue, optionally
 * auto-approves the safest ones, and runs `brain dream`. Everything it does is written to a
 * state directory (session log, run log, daily digests) so it can always be inspected.
 *
 * Scheduling (launchd job, catch-up on next session start) lives in `reflect-schedule.ts`.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { defaultDaemonStateDbPath, type DaemonStateStore, type PendingMemoryRecord } from "../daemon/state.ts";
import { resolveProjectSlugForCwd } from "../vault.ts";
import {
  approvePendingMemory,
  isNearDuplicateText,
  jaccard,
  stageCandidates,
  type ExtractedCandidate,
} from "./capture.ts";
import { runDreamConsolidation, type DreamReport } from "./dream.ts";
import { scanForSecrets } from "./guard.ts";
import { listMemories, MEMORY_CATEGORIES, type MemoryScope } from "./store.ts";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

export const REFLECT_HOUR = 19;
const LOOKBACK_DAYS = 7;
const MAX_SESSIONS_PER_RUN = 12;
const MAX_TRANSCRIPT_FILE_BYTES = 40 * 1024 * 1024;
const MAX_TRANSCRIPT_PROMPT_CHARS = 60_000;
const MIN_TRANSCRIPT_CHARS = 600;
const USER_MESSAGE_CHARS = 1_500;
const ASSISTANT_MESSAGE_CHARS = 700;
const MAX_MEMORIES_PER_SESSION = 6;
const AUTO_APPROVE_MIN_CONFIDENCE = 0.85;
const AUTO_APPROVE_MAX_PER_RUN = 10;
/** Overlap with an existing active memory at or above this goes to manual review. */
const OVERLAP_REVIEW_THRESHOLD = 0.45;
export const SHADOW_NIGHTS_REQUIRED = 7;
const RETRY_AFTER_MS = 60 * 60 * 1000;
const STALE_LOCK_MS = 3 * 60 * 60 * 1000;
const SUMMARIZE_TIMEOUT_MS = 4 * 60 * 1000;

// ---------------------------------------------------------------------------
// State directory, session log, run state
// ---------------------------------------------------------------------------

export type SessionRecord = {
  session: string;
  cwd: string;
  transcriptPath: string;
  app: string;
  endedAt: string;
};

export type ReflectState = {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
  /** Session id -> transcript size when it was last reflected on. */
  processed: Record<string, { at: string; size: number }>;
  /** Successful nights that only reported what auto-approve would have done. */
  shadowNights: number;
  autoApprove: boolean;
};

export function reflectDir(vaultPath: string): string {
  const override = process.env.BRAIN_REFLECT_DIR?.trim();
  if (override) return override;
  const db = defaultDaemonStateDbPath(vaultPath);
  const id = basename(db).replace(/^daemon-/, "").replace(/\.sqlite$/, "");
  const suffix = id || createHash("sha256").update(vaultPath).digest("hex").slice(0, 16);
  return join(dirname(db), `reflect-${suffix}`);
}

export function reflectPaths(vaultPath: string) {
  const dir = reflectDir(vaultPath);
  return {
    dir,
    sessions: join(dir, "sessions.jsonl"),
    state: join(dir, "state.json"),
    log: join(dir, "reflect.log"),
    lock: join(dir, "run.lock"),
    digests: join(dir, "digests"),
    launchdLog: join(dir, "launchd.log"),
  };
}

function emptyState(): ReflectState {
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastStatus: null,
    lastError: null,
    processed: {},
    shadowNights: 0,
    autoApprove: false,
  };
}

export async function loadReflectState(vaultPath: string): Promise<ReflectState> {
  try {
    const raw = await readFile(reflectPaths(vaultPath).state, "utf8");
    return { ...emptyState(), ...(JSON.parse(raw) as Partial<ReflectState>) };
  } catch {
    return emptyState();
  }
}

export async function saveReflectState(vaultPath: string, state: ReflectState): Promise<void> {
  const paths = reflectPaths(vaultPath);
  await mkdir(paths.dir, { recursive: true });
  const tmp = `${paths.state}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, paths.state);
}

export async function appendReflectLog(vaultPath: string, line: string): Promise<void> {
  const paths = reflectPaths(vaultPath);
  await mkdir(paths.dir, { recursive: true });
  await appendFile(paths.log, `${new Date().toISOString()} ${line}\n`, "utf8");
}

/** Called by `brain capture` at session end. Only records; nothing is read yet. */
export async function recordSession(vaultPath: string, record: SessionRecord): Promise<void> {
  const paths = reflectPaths(vaultPath);
  await mkdir(paths.dir, { recursive: true });
  await appendFile(paths.sessions, `${JSON.stringify(record)}\n`, "utf8");
}

/** Latest record per session id, oldest first. */
export async function readSessionRecords(vaultPath: string): Promise<SessionRecord[]> {
  let raw = "";
  try {
    raw = await readFile(reflectPaths(vaultPath).sessions, "utf8");
  } catch {
    return [];
  }
  const latest = new Map<string, SessionRecord>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as SessionRecord;
      if (!rec.session || !rec.transcriptPath) continue;
      latest.set(rec.session, rec);
    } catch {
      /* skip a torn line */
    }
  }
  return [...latest.values()].sort((a, b) => a.endedAt.localeCompare(b.endedAt));
}

// ---------------------------------------------------------------------------
// Due-time logic (19:00 local, catch up on next open)
// ---------------------------------------------------------------------------

/** The most recent scheduled time (19:00 local) that is not in the future. */
export function mostRecentScheduledTime(now: Date, hour = REFLECT_HOUR): Date {
  const t = new Date(now);
  t.setHours(hour, 0, 0, 0);
  if (t.getTime() > now.getTime()) t.setDate(t.getDate() - 1);
  return t;
}

export type DueDecision = { due: boolean; reason: string };

export function evaluateDue(state: ReflectState, now: Date, hour = REFLECT_HOUR): DueDecision {
  const target = mostRecentScheduledTime(now, hour);
  const lastSuccess = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : Number.NaN;
  if (!Number.isNaN(lastSuccess) && lastSuccess >= target.getTime()) {
    return { due: false, reason: "already ran since the last scheduled time" };
  }
  const lastAttempt = state.lastAttemptAt ? Date.parse(state.lastAttemptAt) : Number.NaN;
  if (!Number.isNaN(lastAttempt) && now.getTime() - lastAttempt < RETRY_AFTER_MS) {
    return { due: false, reason: "attempted less than an hour ago" };
  }
  return { due: true, reason: `no successful run since ${target.toISOString()}` };
}

// ---------------------------------------------------------------------------
// Run lock
// ---------------------------------------------------------------------------

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function isReflectRunning(vaultPath: string): Promise<boolean> {
  try {
    const raw = await readFile(reflectPaths(vaultPath).lock, "utf8");
    const info = JSON.parse(raw) as { pid: number; startedAt: string };
    const age = Date.now() - Date.parse(info.startedAt);
    return processAlive(info.pid) && age < STALE_LOCK_MS;
  } catch {
    return false;
  }
}

async function acquireLock(vaultPath: string): Promise<boolean> {
  const paths = reflectPaths(vaultPath);
  await mkdir(paths.dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(paths.lock, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      await handle.close();
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (await isReflectRunning(vaultPath)) return false;
      await rm(paths.lock, { force: true });
    }
  }
  return false;
}

async function releaseLock(vaultPath: string): Promise<void> {
  await rm(reflectPaths(vaultPath).lock, { force: true });
}

// ---------------------------------------------------------------------------
// Transcript reading and the model prompt
// ---------------------------------------------------------------------------

function textBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function cleanMessageText(raw: string): string {
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, "[pasted content omitted]")
    .trim();
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} …`;
}

/**
 * Reduce a Claude Code transcript (JSONL) to the conversational text: user and assistant text
 * only, no tool calls or results, no subagent chatter. Long transcripts keep the opening and
 * the (larger) ending.
 */
export function extractTranscriptText(
  jsonl: string,
  maxChars = MAX_TRANSCRIPT_PROMPT_CHARS,
): { text: string; userMessages: number } {
  const lines: string[] = [];
  let userMessages = 0;
  for (const raw of jsonl.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let obj: { type?: unknown; isSidechain?: unknown; message?: { role?: unknown; content?: unknown } };
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (obj.isSidechain === true) continue;
    // Only real conversation entries. Other record types (request blobs, attachments, cost
    // state) can carry a message with a role too, but are not part of the conversation.
    const role = obj.type;
    if (role !== "user" && role !== "assistant") continue;
    const text = cleanMessageText(textBlocks(obj.message?.content));
    if (!text) continue;
    if (role === "user") {
      if (/^(?:<command-|<local-command|Caveat:|\[Request interrupted)/.test(text)) continue;
      userMessages++;
      lines.push(`USER: ${clip(text, USER_MESSAGE_CHARS)}`);
    } else {
      lines.push(`ASSISTANT: ${clip(text, ASSISTANT_MESSAGE_CHARS)}`);
    }
  }
  const joined = lines.join("\n\n");
  if (joined.length <= maxChars) return { text: joined, userMessages };
  const head = Math.floor(maxChars * 0.25);
  const tail = maxChars - head;
  return {
    text: `${joined.slice(0, head)}\n\n[... middle of the session omitted ...]\n\n${joined.slice(-tail)}`,
    userMessages,
  };
}

export function buildReflectPrompt(repoName: string, transcriptText: string): string {
  return `You are the reflection step of a personal memory system. Below is the transcript of one coding-assistant session in the repository "${repoName}".

Extract only things that will still matter in a FUTURE session and that cannot be re-derived by reading the repo or its git history. Useful kinds:
- decisions: what was chosen and why
- gotchas: a trap, a root cause, or a workaround
- preferences: how the user wants work done
- facts: non-obvious constraints or environment and process facts

Do NOT include: task status, what was done this session, code structure, anything visible in the code or commits, secrets or credentials, speculation, or anything the user did not confirm.

For each memory:
- title: at most 70 characters.
- content: one or two sentences, at most 400 characters, understandable with no other context.
- category: one of ${MEMORY_CATEGORIES.join(", ")}.
- scope: "project" unless it is a standing preference that applies to every repo, then "global".
- confidence: 0 to 1, how sure you are it is correct AND durable.
- durable_reason: one short sentence on why it matters later.
- derivable_from_repo: true if it could be learned from the code, docs or git history.

Return at most ${MAX_MEMORIES_PER_SESSION} memories, or an empty list. Output ONLY JSON, no commentary:
{"memories":[{"title":"","content":"","category":"decisions","scope":"project","confidence":0.9,"durable_reason":"","derivable_from_repo":false}]}

--- TRANSCRIPT ---
${transcriptText}`;
}

const ModelMemorySchema = z.object({
  title: z.string().min(3),
  content: z.string().min(10),
  category: z.enum(MEMORY_CATEGORIES),
  scope: z.enum(["project", "global"]),
  confidence: z.number().min(0).max(1),
  durable_reason: z.string().default(""),
  derivable_from_repo: z.boolean().default(false),
});
export type ModelMemory = z.infer<typeof ModelMemorySchema>;

/** Tolerant parser: finds the outermost JSON object in the model output and validates each item. */
export function parseModelMemories(output: string): ModelMemory[] {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model output contained no JSON object");
  const parsed = JSON.parse(output.slice(start, end + 1)) as { memories?: unknown };
  if (!Array.isArray(parsed.memories)) throw new Error("model output had no memories array");
  const out: ModelMemory[] = [];
  for (const item of parsed.memories) {
    const result = ModelMemorySchema.safeParse(item);
    if (result.success) out.push(result.data);
  }
  return out.slice(0, MAX_MEMORIES_PER_SESSION);
}

export type Summarizer = (prompt: string) => Promise<string>;

/**
 * Summarizer backed by the `claude` CLI in print mode: no tools, no MCP servers, no saved
 * session. `BRAIN_REFLECT_CHILD=1` makes the session hooks skip it, otherwise the nightly run
 * would capture its own sessions.
 */
export function claudeSummarizer(opts: { bin?: string; model?: string; timeoutMs?: number } = {}): Summarizer {
  const bin = opts.bin ?? process.env.BRAIN_CLAUDE_BIN?.trim() ?? "claude";
  const model = opts.model ?? process.env.BRAIN_REFLECT_MODEL?.trim() ?? "sonnet";
  const timeoutMs = opts.timeoutMs ?? SUMMARIZE_TIMEOUT_MS;
  return (prompt) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(
        bin,
        ["-p", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--model", model],
        { env: { ...process.env, BRAIN_REFLECT_CHILD: "1" }, stdio: ["pipe", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`claude timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(`claude exited with ${code}: ${stderr.trim().slice(0, 300)}`));
      });
      child.stdin.on("error", () => {
        /* the close handler reports the failure */
      });
      child.stdin.end(prompt);
    });
}

// ---------------------------------------------------------------------------
// Auto-approve selection
// ---------------------------------------------------------------------------

export type AutoApproveVerdict = { eligible: boolean; why: string };

/**
 * Decide whether a staged candidate may be approved without review. Every rule must pass;
 * the first failure is reported so the digest can say why an item stayed manual.
 */
export function judgeAutoApprove(
  rec: Pick<PendingMemoryRecord, "scope" | "reason" | "confidence" | "tags" | "title" | "content" | "project">,
  activeInProject: { id: string; title: string; content: string }[],
): AutoApproveVerdict {
  if (rec.tags.includes("git") || rec.reason === "git commit signal") {
    return { eligible: false, why: "commit-subject signal" };
  }
  if (!rec.tags.includes("reflected")) return { eligible: false, why: "not from a reflected transcript" };
  if (rec.scope !== "project") return { eligible: false, why: "global scope needs manual review" };
  if (rec.confidence < AUTO_APPROVE_MIN_CONFIDENCE) {
    return { eligible: false, why: `confidence ${rec.confidence.toFixed(2)} is below ${AUTO_APPROVE_MIN_CONFIDENCE}` };
  }
  if (!rec.reason.trim()) return { eligible: false, why: "no stated reason it is durable" };
  if (scanForSecrets(rec.title, rec.content).length > 0) return { eligible: false, why: "possible secret" };

  const text = `${rec.title} ${rec.content}`;
  for (const existing of activeInProject) {
    const existingText = `${existing.title} ${existing.content}`;
    if (isNearDuplicateText(existingText, text)) return { eligible: false, why: `duplicate of ${existing.id}` };
    if (jaccard(existingText, text) >= OVERLAP_REVIEW_THRESHOLD) {
      return { eligible: false, why: `overlaps existing memory ${existing.id}` };
    }
  }
  return { eligible: true, why: "passed all checks" };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export type ReflectRunOptions = {
  summarize: Summarizer;
  /** Why this run started: launchd, catchup, manual. */
  reason?: string;
  now?: Date;
  /** Call the model and report, but write nothing (no pending items, no state, no digest file). */
  dryRun?: boolean;
  /** Test hook: skip the dream step. */
  skipDream?: boolean;
};

export type SessionOutcome = {
  session: string;
  project: string;
  status: "reflected" | "skipped" | "error";
  detail: string;
  staged: number;
};

export type ReflectRunResult = {
  ran: boolean;
  skippedBecause?: string;
  sessions: SessionOutcome[];
  staged: PendingMemoryRecord[];
  autoApproved: { id: string; title: string; memoryId: string | null }[];
  wouldAutoApprove: { id: string; title: string }[];
  keptManual: { id: string; title: string; why: string }[];
  droppedDerivable: number;
  droppedSecrets: number;
  dream: string;
  digest: string;
  digestPath: string | null;
  ok: boolean;
};

function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

export async function runReflect(
  vaultPath: string,
  store: DaemonStateStore,
  opts: ReflectRunOptions,
): Promise<ReflectRunResult> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const reason = opts.reason ?? "manual";
  const blank: ReflectRunResult = {
    ran: false,
    sessions: [],
    staged: [],
    autoApproved: [],
    wouldAutoApprove: [],
    keptManual: [],
    droppedDerivable: 0,
    droppedSecrets: 0,
    dream: "not run",
    digest: "",
    digestPath: null,
    ok: true,
  };

  if (!dryRun && !(await acquireLock(vaultPath))) {
    return { ...blank, skippedBecause: "another reflection run is in progress" };
  }

  const state = await loadReflectState(vaultPath);
  const result: ReflectRunResult = { ...blank, ran: true };
  try {
    if (!dryRun) {
      state.lastAttemptAt = now.toISOString();
      await saveReflectState(vaultPath, state);
      await appendReflectLog(vaultPath, `run start reason=${reason}`);
    }

    const cutoff = now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
    const records = (await readSessionRecords(vaultPath)).filter((r) => Date.parse(r.endedAt) >= cutoff);
    const todo: { rec: SessionRecord; size: number }[] = [];
    for (const rec of records) {
      let size: number;
      try {
        const info = await stat(rec.transcriptPath);
        if (!info.isFile()) continue;
        size = info.size;
      } catch {
        continue;
      }
      const done = state.processed[rec.session];
      if (done && size <= done.size + 20 * 1024) continue;
      todo.push({ rec, size });
    }
    const batch = todo.slice(0, MAX_SESSIONS_PER_RUN);
    if (todo.length > batch.length) {
      await appendReflectLog(vaultPath, `deferred ${todo.length - batch.length} sessions to the next run`);
    }

    for (const { rec, size } of batch) {
      const project = await resolveProjectSlugForCwd(vaultPath, rec.cwd);
      const outcome: SessionOutcome = { session: rec.session, project, status: "skipped", detail: "", staged: 0 };
      result.sessions.push(outcome);
      try {
        if (size > MAX_TRANSCRIPT_FILE_BYTES) {
          outcome.detail = "transcript too large";
          state.processed[rec.session] = { at: now.toISOString(), size };
          continue;
        }
        const { text, userMessages } = extractTranscriptText(await readFile(rec.transcriptPath, "utf8"));
        if (userMessages < 2 || text.length < MIN_TRANSCRIPT_CHARS) {
          outcome.detail = "too short to reflect on";
          state.processed[rec.session] = { at: now.toISOString(), size };
          continue;
        }

        const raw = await opts.summarize(buildReflectPrompt(basename(rec.cwd) || project, text));
        const memories = parseModelMemories(raw);
        const candidates: ExtractedCandidate[] = [];
        for (const m of memories) {
          if (m.derivable_from_repo) {
            result.droppedDerivable++;
            continue;
          }
          if (scanForSecrets(m.title, m.content).length > 0) {
            result.droppedSecrets++;
            continue;
          }
          candidates.push({
            title: m.title.trim(),
            content: m.content.trim(),
            scope: m.scope as MemoryScope,
            project: m.scope === "project" ? project : null,
            category: m.category,
            tags: ["captured", "reflected"],
            reason: m.durable_reason.trim(),
            confidence: m.confidence,
          });
        }

        outcome.status = "reflected";
        outcome.detail = `${memories.length} proposed, ${candidates.length} kept`;
        if (!dryRun) {
          const staged = await stageCandidates(vaultPath, store, candidates, {
            app: rec.app,
            session: rec.session,
          });
          result.staged.push(...staged.staged);
          outcome.staged = staged.staged.length;
          outcome.detail += `, ${staged.staged.length} staged, ${staged.skippedDuplicates} duplicates`;
          state.processed[rec.session] = { at: now.toISOString(), size };
        }
      } catch (err) {
        outcome.status = "error";
        outcome.detail = err instanceof Error ? err.message : String(err);
        await appendReflectLog(vaultPath, `session ${shortId(rec.session)} error: ${outcome.detail}`);
      }
    }

    await selectAutoApprovals(vaultPath, store, state, result, dryRun);

    if (!opts.skipDream && !dryRun) {
      try {
        const report: DreamReport = await runDreamConsolidation(vaultPath, {
          apply: state.autoApprove,
          embedder: null,
        });
        result.dream = `${state.autoApprove ? "applied" : "dry-run"}: ${report.summary}`;
      } catch (err) {
        result.dream = `failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const attempted = result.sessions.filter((s) => s.status !== "skipped").length;
    const failed = result.sessions.filter((s) => s.status === "error").length;
    result.ok = failed === 0 || failed < attempted;

    result.digest = renderDigest(now, reason, dryRun, state, result);
    if (!dryRun) {
      state.lastStatus = result.ok ? "ok" : "error";
      state.lastError = result.ok ? null : result.sessions.find((s) => s.status === "error")?.detail ?? "unknown error";
      if (result.ok) {
        state.lastSuccessAt = now.toISOString();
        // A shadow night is one that actually had something to report; empty runs do not count.
        const reflectedSomething = result.sessions.some((s) => s.status === "reflected");
        if (!state.autoApprove && reflectedSomething) state.shadowNights++;
      }
      await saveReflectState(vaultPath, state);
      const paths = reflectPaths(vaultPath);
      await mkdir(paths.digests, { recursive: true });
      result.digestPath = join(paths.digests, `${localDay(now)}.md`);
      await appendFile(result.digestPath, `${result.digest}\n`, "utf8");
      await appendReflectLog(
        vaultPath,
        `run end ok=${result.ok} sessions=${result.sessions.length} staged=${result.staged.length} approved=${result.autoApproved.length}`,
      );
    }
    return result;
  } finally {
    if (!dryRun) await releaseLock(vaultPath);
  }
}

async function selectAutoApprovals(
  vaultPath: string,
  store: DaemonStateStore,
  state: ReflectState,
  result: ReflectRunResult,
  dryRun: boolean,
): Promise<void> {
  if (!result.staged.length) return;
  const active = await listMemories(vaultPath, { status: "active", limit: 400 });
  let approvedCount = 0;
  for (const rec of result.staged) {
    const inProject = active.filter((m) => m.scope === "project" && m.project === rec.project);
    const verdict = judgeAutoApprove(rec, inProject);
    if (!verdict.eligible) {
      result.keptManual.push({ id: rec.id, title: rec.title, why: verdict.why });
      continue;
    }
    if (approvedCount >= AUTO_APPROVE_MAX_PER_RUN) {
      result.keptManual.push({ id: rec.id, title: rec.title, why: "nightly auto-approve cap reached" });
      continue;
    }
    if (!state.autoApprove || dryRun) {
      result.wouldAutoApprove.push({ id: rec.id, title: rec.title });
      continue;
    }
    try {
      const approved = await approvePendingMemory(vaultPath, store, rec.id, { embedder: null });
      approvedCount++;
      result.autoApproved.push({
        id: rec.id,
        title: rec.title,
        memoryId: approved.pending.promotedMemoryId ?? null,
      });
    } catch (err) {
      result.keptManual.push({
        id: rec.id,
        title: rec.title,
        why: `approval failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
}

function renderDigest(
  now: Date,
  reason: string,
  dryRun: boolean,
  state: ReflectState,
  r: ReflectRunResult,
): string {
  const mode = state.autoApprove
    ? "auto-approve ON"
    : `auto-approve OFF, shadow night ${Math.min(state.shadowNights + (dryRun ? 0 : 1), SHADOW_NIGHTS_REQUIRED)}/${SHADOW_NIGHTS_REQUIRED}`;
  const out: string[] = [
    `## Reflection run ${now.toISOString()} (${reason}${dryRun ? ", dry run" : ""})`,
    "",
    `Mode: ${mode}. Result: ${r.ok ? "ok" : "errors"}.`,
    "",
    `### Sessions (${r.sessions.length})`,
  ];
  if (!r.sessions.length) out.push("Nothing new to reflect on.");
  for (const s of r.sessions) {
    out.push(`- ${shortId(s.session)} [${s.project}] ${s.status}: ${s.detail}`);
  }
  out.push("", `### Staged for review (${r.staged.length})`);
  for (const rec of r.staged) out.push(`- ${rec.id} [${rec.project ?? "global"}] ${rec.title} (conf ${rec.confidence.toFixed(2)})`);
  if (r.autoApproved.length) {
    out.push("", `### Auto-approved (${r.autoApproved.length}). Remove with \`brain memory delete <memory-id>\``);
    for (const a of r.autoApproved) out.push(`- ${a.id} -> ${a.memoryId ?? "?"} ${a.title}`);
  }
  if (r.wouldAutoApprove.length) {
    out.push("", `### Would auto-approve if enabled (${r.wouldAutoApprove.length})`);
    for (const a of r.wouldAutoApprove) out.push(`- ${a.id} ${a.title}`);
  }
  if (r.keptManual.length) {
    out.push("", `### Left for manual review (${r.keptManual.length})`);
    for (const k of r.keptManual) out.push(`- ${k.id} ${k.title}: ${k.why}`);
  }
  out.push(
    "",
    `Dropped by the filter: ${r.droppedDerivable} derivable from the repo, ${r.droppedSecrets} possible secrets.`,
    `Dream: ${r.dream}`,
    "",
    "Review with `brain pending list`, then `brain pending approve <id>` or `brain pending dismiss <id>`.",
  );
  return out.join("\n");
}
