import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DaemonStateStore } from "../daemon/index.ts";
import { moduleDir } from "../runtime.ts";
import { resolveProjectSlugForCwd } from "../vault.ts";
import { ingestSessionToPending, listMemories } from "./index.ts";
import {
  buildReflectPrompt,
  evaluateDue,
  extractTranscriptText,
  judgeAutoApprove,
  loadReflectState,
  mostRecentScheduledTime,
  parseModelMemories,
  readSessionRecords,
  recordSession,
  reflectPaths,
  runReflect,
  saveReflectState,
  type ReflectState,
  type Summarizer,
} from "./reflect.ts";
import { buildLaunchdPlist } from "./reflect-schedule.ts";

function state(over: Partial<ReflectState> = {}): ReflectState {
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastStatus: null,
    lastError: null,
    processed: {},
    shadowNights: 0,
    autoApprove: false,
    ...over,
  };
}

/** Local-time date, so the 19:00 logic is tested the way it runs. */
function at(y: number, mo: number, d: number, h: number, mi = 0): Date {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

function jsonl(entries: object[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n");
}

function userMsg(text: string) {
  return { type: "user", message: { role: "user", content: text } };
}
function assistantMsg(text: string) {
  return { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
}

const PAD = " The gateway pool must stay small because each worker holds a connection for the whole request.".repeat(4);

function realTranscript(): string {
  return jsonl([
    userMsg(`Why does the gateway run out of connections?${PAD}`),
    assistantMsg(`Session mode pins a server connection per client.${PAD}`),
    userMsg(`OK so switch the pool to transaction mode and remember that.${PAD}`),
    assistantMsg(`Done, switched to transaction mode.${PAD}`),
  ]);
}

describe("when the reflection is due (19:00 local, catch up on next open)", () => {
  it("targets today at 19:00 once it has passed, otherwise yesterday", () => {
    assert.deepEqual(mostRecentScheduledTime(at(2026, 5, 10, 20)), at(2026, 5, 10, 19));
    assert.deepEqual(mostRecentScheduledTime(at(2026, 5, 10, 9)), at(2026, 5, 9, 19));
  });

  it("is due when it has never run, and not due after a run since the last 19:00", () => {
    assert.equal(evaluateDue(state(), at(2026, 5, 10, 20)).due, true);
    const ranAt = at(2026, 5, 10, 19, 5).toISOString();
    assert.equal(evaluateDue(state({ lastSuccessAt: ranAt }), at(2026, 5, 10, 22)).due, false);
    // Next morning, before 19:00: yesterday's 19:00 run still counts.
    assert.equal(evaluateDue(state({ lastSuccessAt: ranAt }), at(2026, 5, 11, 9)).due, false);
  });

  it("catches up when the 19:00 run was missed, for example a laptop that was off", () => {
    const ranYesterday = at(2026, 5, 9, 19, 5).toISOString();
    // Opened at 22:00 the next day: 19:00 passed without a run.
    assert.equal(evaluateDue(state({ lastSuccessAt: ranYesterday }), at(2026, 5, 10, 22)).due, true);
    // Opened the following morning: still owed.
    assert.equal(evaluateDue(state({ lastSuccessAt: ranYesterday }), at(2026, 5, 11, 9)).due, true);
  });

  it("does not retry within an hour of a failed attempt", () => {
    const failed = state({ lastAttemptAt: at(2026, 5, 10, 20, 10).toISOString(), lastStatus: "error" });
    assert.equal(evaluateDue(failed, at(2026, 5, 10, 20, 40)).due, false);
    assert.equal(evaluateDue(failed, at(2026, 5, 10, 21, 30)).due, true);
  });
});

describe("transcript reading", () => {
  it("keeps conversation text only: no tool results, subagent chatter, reminders or other record types", () => {
    const raw = jsonl([
      userMsg(`First question${PAD}`),
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "SECRET TOOL OUTPUT" }] } },
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent chatter" }] } },
      { type: "api-request-blob", message: { role: "user", content: "request blob" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }, { type: "text", text: "Visible answer" }] } },
      userMsg("<system-reminder>hidden reminder</system-reminder>Second question"),
      userMsg("<command-name>/clear</command-name>"),
    ]);
    const { text, userMessages } = extractTranscriptText(raw);
    assert.equal(userMessages, 2);
    assert.match(text, /USER: First question/);
    assert.match(text, /ASSISTANT: Visible answer/);
    assert.match(text, /USER: Second question/);
    for (const banned of ["SECRET TOOL OUTPUT", "subagent chatter", "request blob", "hidden reminder", "/clear"]) {
      assert.ok(!text.includes(banned), `should not include ${banned}`);
    }
  });

  it("keeps the opening and the larger ending of a long transcript", () => {
    const entries = [];
    for (let i = 0; i < 200; i++) entries.push(userMsg(`message number ${i} ${"x".repeat(300)}`));
    const { text } = extractTranscriptText(jsonl(entries), 5_000);
    assert.ok(text.length < 5_200);
    assert.match(text, /message number 0 /);
    assert.match(text, /message number 199 /);
    assert.match(text, /middle of the session omitted/);
  });

  it("puts the repo name and the transcript in the prompt", () => {
    const prompt = buildReflectPrompt("my-repo", "USER: hello");
    assert.match(prompt, /"my-repo"/);
    assert.match(prompt, /USER: hello/);
  });
});

describe("model output parsing", () => {
  const good = {
    title: "Pool uses transaction mode",
    content: "The gateway pool runs in transaction mode because session mode exhausts connections.",
    category: "decisions",
    scope: "project",
    confidence: 0.9,
    durable_reason: "Explains a non-obvious pool setting.",
    derivable_from_repo: false,
  };

  it("finds the JSON through surrounding text and drops invalid items", () => {
    const out = parseModelMemories(
      `Here you go:\n${JSON.stringify({ memories: [good, { title: "x" }, { ...good, category: "bogus" }] })}\nDone.`,
    );
    assert.equal(out.length, 1);
    assert.equal(out[0]?.title, good.title);
  });

  it("accepts an empty list and rejects non-JSON output", () => {
    assert.deepEqual(parseModelMemories('{"memories":[]}'), []);
    assert.throws(() => parseModelMemories("I could not find anything."));
    assert.throws(() => parseModelMemories('{"other":1}'));
  });
});

describe("auto-approve filter", () => {
  const base = {
    scope: "project" as const,
    reason: "Explains a non-obvious setting.",
    confidence: 0.9,
    tags: ["captured", "reflected"],
    title: "Pool uses transaction mode",
    content: "The gateway pool runs in transaction mode because session mode exhausts connections.",
    project: "gateway",
  };

  it("passes a clean, confident, project-scoped, reflected item", () => {
    assert.equal(judgeAutoApprove(base, []).eligible, true);
  });

  it("never approves commit subjects, global scope, low confidence, or items with no reason", () => {
    assert.equal(judgeAutoApprove({ ...base, tags: ["captured", "git"], reason: "git commit signal" }, []).eligible, false);
    assert.equal(judgeAutoApprove({ ...base, tags: ["captured"] }, []).eligible, false);
    assert.match(judgeAutoApprove({ ...base, scope: "global" }, []).why, /global/);
    assert.match(judgeAutoApprove({ ...base, confidence: 0.8 }, []).why, /below/);
    assert.match(judgeAutoApprove({ ...base, reason: "  " }, []).why, /durable/);
  });

  it("sends duplicates and overlaps with existing memories to manual review", () => {
    const dup = [{ id: "m_1", title: base.title, content: base.content }];
    assert.match(judgeAutoApprove(base, dup).why, /duplicate of m_1/);
    const overlap = [
      {
        id: "m_2",
        title: "Gateway pool mode",
        content: "The gateway pool runs in session mode for admin tooling and exhausts connections.",
      },
    ];
    assert.match(judgeAutoApprove(base, overlap).why, /overlaps existing memory m_2/);
    const unrelated = [{ id: "m_3", title: "Release cadence", content: "Releases ship on Thursdays after QA signs off." }];
    assert.equal(judgeAutoApprove(base, unrelated).eligible, true);
  });
});

describe("a reflection run", () => {
  let root: string;
  let vault: string;
  let appDir: string;
  let store: DaemonStateStore;
  let prevDir: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ai-mcp-brain-reflect-"));
    vault = join(root, "vault");
    appDir = join(root, "my-app");
    await mkdir(appDir, { recursive: true });
    prevDir = process.env.BRAIN_REFLECT_DIR;
    process.env.BRAIN_REFLECT_DIR = join(root, "reflect");
    store = await DaemonStateStore.open(vault, { dbPath: join(root, "daemon.sqlite") });
  });

  afterEach(async () => {
    store.close();
    if (prevDir === undefined) delete process.env.BRAIN_REFLECT_DIR;
    else process.env.BRAIN_REFLECT_DIR = prevDir;
    await rm(root, { recursive: true, force: true });
  });

  async function logSession(id: string, transcript = realTranscript()): Promise<void> {
    const file = join(root, `${id}.jsonl`);
    await writeFile(file, transcript, "utf8");
    await recordSession(vault, {
      session: id,
      cwd: appDir,
      transcriptPath: file,
      app: "claude",
      endedAt: new Date().toISOString(),
    });
  }

  const memory = (over: Record<string, unknown>) => ({
    title: "Pool uses transaction mode",
    content: "The gateway pool runs in transaction mode because session mode exhausts connections.",
    category: "decisions",
    scope: "project",
    confidence: 0.92,
    durable_reason: "Explains a non-obvious pool setting.",
    derivable_from_repo: false,
    ...over,
  });

  const summarizerReturning =
    (memories: object[]): Summarizer =>
    async () =>
      JSON.stringify({ memories });

  it("first runs in shadow mode: stages items, reports what it would approve, approves nothing", async () => {
    await logSession("sess-1");
    const result = await runReflect(vault, store, {
      summarize: summarizerReturning([
        memory({}),
        memory({ title: "Derivable fact", content: "The pool size constant lives in config.ts.", derivable_from_repo: true }),
        memory({
          title: "Prefers short digests",
          content: "The user wants nightly digests to stay under one screen of text.",
          category: "preferences",
          scope: "global",
        }),
        memory({
          title: "Maybe use a replica",
          content: "A read replica might help the report queries, not confirmed yet.",
          confidence: 0.55,
        }),
      ]),
      reason: "test",
    });

    assert.equal(result.ok, true);
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0]?.project, "my-app");
    assert.equal(result.staged.length, 3);
    assert.equal(result.droppedDerivable, 1);
    assert.equal(result.autoApproved.length, 0);
    assert.deepEqual(result.wouldAutoApprove.map((w) => w.title), ["Pool uses transaction mode"]);
    assert.equal(result.keptManual.length, 2);
    assert.equal((await listMemories(vault, { status: "active", limit: 50 })).length, 0);
    assert.match(result.dream, /^dry-run/);

    const saved = await loadReflectState(vault);
    assert.equal(saved.lastStatus, "ok");
    assert.equal(saved.shadowNights, 1);
    assert.ok(saved.lastSuccessAt);
    assert.ok(saved.processed["sess-1"]);

    assert.ok(result.digestPath);
    const digest = await readFile(result.digestPath!, "utf8");
    assert.match(digest, /Would auto-approve if enabled \(1\)/);
    assert.match(digest, /shadow night 1\/7/);
    assert.ok((await stat(reflectPaths(vault).log)).size > 0);

    // The same session is not reflected on twice.
    const again = await runReflect(vault, store, { summarize: summarizerReturning([memory({})]), skipDream: true });
    assert.equal(again.sessions.length, 0);
  });

  it("approves only the items that pass the filter once auto-approve is on", async () => {
    await saveReflectState(vault, state({ autoApprove: true, shadowNights: 7 }));
    await logSession("sess-2");
    const result = await runReflect(vault, store, {
      summarize: summarizerReturning([
        memory({ title: "Webhook retries cap at five", content: "The billing webhook gives up after five retries, so replays must be manual.", category: "gotchas" }),
        memory({ title: "Weak guess", content: "Probably the cache layer is what makes the dashboard slow today.", confidence: 0.5 }),
      ]),
      skipDream: true,
    });

    assert.equal(result.autoApproved.length, 1);
    assert.equal(result.autoApproved[0]?.title, "Webhook retries cap at five");
    assert.equal(result.keptManual.length, 1);
    const active = await listMemories(vault, { status: "active", limit: 50 });
    assert.equal(active.length, 1);
    assert.equal(active[0]?.project, "my-app");
    assert.equal(store.listPendingMemories({ status: "pending", limit: 50 }).length, 1);
    assert.equal((await loadReflectState(vault)).shadowNights, 7, "shadow count stops once auto-approve is on");
  });

  it("does not count a run with nothing to reflect on as a shadow night", async () => {
    const result = await runReflect(vault, store, { summarize: summarizerReturning([]), skipDream: true });
    assert.equal(result.ok, true);
    const saved = await loadReflectState(vault);
    assert.ok(saved.lastSuccessAt, "an empty run still satisfies the schedule");
    assert.equal(saved.shadowNights, 0);
  });

  it("makes no writes in dry-run mode", async () => {
    await logSession("sess-3");
    const result = await runReflect(vault, store, {
      summarize: summarizerReturning([memory({})]),
      dryRun: true,
    });
    assert.equal(result.ran, true);
    assert.equal(result.staged.length, 0);
    assert.equal(result.digestPath, null);
    assert.equal(store.listPendingMemories({ status: "pending", limit: 50 }).length, 0);
    assert.equal((await loadReflectState(vault)).lastAttemptAt, null);
  });

  it("retries a session whose summary failed and still records the failure", async () => {
    await logSession("sess-4");
    const failing: Summarizer = async () => {
      throw new Error("claude exited with 1: not logged in");
    };
    const failed = await runReflect(vault, store, { summarize: failing, skipDream: true });
    assert.equal(failed.ok, false);
    const afterFail = await loadReflectState(vault);
    assert.equal(afterFail.lastStatus, "error");
    assert.match(afterFail.lastError ?? "", /not logged in/);
    assert.equal(afterFail.lastSuccessAt, null, "a failed night must still count as due");
    assert.equal(afterFail.processed["sess-4"], undefined);

    const retried = await runReflect(vault, store, { summarize: summarizerReturning([memory({})]), skipDream: true });
    assert.equal(retried.ok, true);
    assert.equal(retried.sessions.length, 1);
  });

  it("skips sessions that are too short to reflect on without calling the model", async () => {
    await logSession("sess-5", jsonl([userMsg("hi"), assistantMsg("hello")]));
    let called = 0;
    const result = await runReflect(vault, store, {
      summarize: async () => {
        called++;
        return '{"memories":[]}';
      },
      skipDream: true,
    });
    assert.equal(called, 0);
    assert.equal(result.sessions[0]?.status, "skipped");
  });

  it("refuses to run twice at once", async () => {
    await logSession("sess-6");
    const slow: Summarizer = async () => {
      await new Promise((r) => setTimeout(r, 250));
      return '{"memories":[]}';
    };
    const [a, b] = await Promise.all([
      runReflect(vault, store, { summarize: slow, skipDream: true }),
      runReflect(vault, store, { summarize: slow, skipDream: true }),
    ]);
    assert.equal([a, b].filter((r) => r.ran).length, 1);
    assert.match([a, b].find((r) => !r.ran)?.skippedBecause ?? "", /in progress/);
  });

  it("keeps the latest record when a session id is logged more than once", async () => {
    await logSession("sess-7");
    await logSession("sess-7");
    const records = await readSessionRecords(vault);
    assert.equal(records.filter((r) => r.session === "sess-7").length, 1);
  });
});

describe("launchd job file", () => {
  it("schedules 19:00, escapes values, and carries only the paths it is given", () => {
    const plist = buildLaunchdPlist({
      label: "com.example.reflect",
      command: "/opt/tools/bun",
      args: ["/srv/brain/src/cli.ts", "reflect", "run", "--reason", "launchd"],
      cwd: "/srv/brain",
      env: { PATH: "/opt/tools:/usr/bin", NOTE: "a & b <c>" },
      hour: 19,
      minute: 0,
      logPath: "/var/log/reflect.log",
    });
    assert.match(plist, /<key>Hour<\/key>\s*<integer>19<\/integer>/);
    assert.match(plist, /<string>reflect<\/string>/);
    assert.match(plist, /a &amp; b &lt;c&gt;/);
    assert.ok(!plist.includes("/Users/"));
  });
});

describe("project name from a working directory", () => {
  it("gives every worktree of one repo the repo folder name, and honors the projects index", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ai-mcp-brain-slug-")));
    try {
      const vault = join(root, "vault");
      const repo = join(root, "my-repo");
      const worktree = join(root, "wt-feature");
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
          cwd: repo,
          stdio: "ignore",
        });
      await mkdir(repo, { recursive: true });
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "init");
      git("worktree", "add", "-q", worktree, "-b", "feature");

      assert.equal(await resolveProjectSlugForCwd(vault, repo), "my-repo");
      assert.equal(await resolveProjectSlugForCwd(vault, worktree), "my-repo");
      assert.equal(await resolveProjectSlugForCwd(vault, join(worktree)), "my-repo");

      await mkdir(join(vault, "_meta"), { recursive: true });
      await writeFile(join(vault, "_meta", "projects-index.md"), `${repo} → custom-name\n`, "utf8");
      assert.equal(await resolveProjectSlugForCwd(vault, worktree), "custom-name");

      const plain = join(root, "Plain Folder");
      await mkdir(plain, { recursive: true });
      assert.equal(await resolveProjectSlugForCwd(vault, plain), "plain-folder");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("commit subjects", () => {
  it("are not harvested from the working directory, but explicit ones still stage", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ai-mcp-brain-commits-")));
    const store = await DaemonStateStore.open(join(root, "vault"), { dbPath: join(root, "daemon.sqlite") });
    try {
      const repo = join(root, "billing-app");
      await mkdir(repo, { recursive: true });
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
          cwd: repo,
          stdio: "ignore",
        });
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "feat: add billing webhook retry handling");

      const fromCwd = await ingestSessionToPending(join(root, "vault"), store, { cwd: repo, app: "claude" });
      assert.equal(fromCwd.totalExtracted, 0);
      assert.equal(fromCwd.staged.length, 0);

      const explicit = await ingestSessionToPending(join(root, "vault"), store, {
        project: "billing-app",
        commits: ["feat: add billing webhook retry handling"],
      });
      assert.equal(explicit.staged.length, 1);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Claude hook template", () => {
  const repoRoot = resolve(moduleDir(import.meta.url), "..", "..");
  const hook = join(repoRoot, "templates", "hooks", "claude", "brain-hook.sh");

  function runHook(kind: string, stdin: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string }> {
    return new Promise((resolveRun, reject) => {
      const child = spawn("bash", [hook, kind], { env, stdio: ["pipe", "pipe", "ignore"] });
      let stdout = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.on("error", reject);
      child.on("close", (code) => resolveRun({ code, stdout }));
      child.stdin.end(stdin);
    });
  }

  it("does nothing inside the reflection job's own claude session", async () => {
    const out = await runHook("session-start", JSON.stringify({ session_id: "x", cwd: "" }), {
      ...process.env,
      BRAIN_REFLECT_CHILD: "1",
      BRAIN_REPO_ROOT: repoRoot,
    });
    assert.equal(out.code, 0);
    assert.equal(out.stdout, "");
  });

  it("logs the session with its transcript path at session end", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-mcp-brain-hook-"));
    try {
      const reflectDir = join(root, "reflect");
      const cwd = join(root, "some-app");
      await mkdir(cwd, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        BRAIN_REPO_ROOT: repoRoot,
        BRAIN_VAULT: join(root, "vault"),
        BRAIN_DAEMON_DB: join(root, "daemon.sqlite"),
        BRAIN_REFLECT_DIR: reflectDir,
        BRAIN_REFLECT_CATCHUP: "0",
      };
      delete env.BRAIN_REFLECT_CHILD;
      const out = await runHook(
        "session-end",
        JSON.stringify({ session_id: "hook-sess", cwd, transcript_path: join(root, "t.jsonl") }),
        env,
      );
      assert.equal(out.code, 0);

      // Session-end capture runs in the background, so wait for the log line.
      const logPath = join(reflectDir, "sessions.jsonl");
      let body = "";
      for (let i = 0; i < 60 && !body; i++) {
        body = await readFile(logPath, "utf8").catch(() => "");
        if (!body) await new Promise((r) => setTimeout(r, 250));
      }
      const rec = JSON.parse(body.trim().split("\n")[0]!) as { session: string; cwd: string; transcriptPath: string };
      assert.equal(rec.session, "hook-sess");
      assert.equal(rec.cwd, cwd);
      assert.equal(rec.transcriptPath, join(root, "t.jsonl"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
