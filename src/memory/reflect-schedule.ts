/**
 * Scheduling for session reflection.
 *
 * Two layers, both calling `brain reflect run`:
 *  1. A launchd job at 19:00 local time (macOS). launchd fires a missed calendar job when the
 *     machine wakes from sleep, but not after a full shutdown.
 *  2. A catch-up check from the SessionStart hook: if the most recent 19:00 passed without a
 *     successful run, start one in the background. This covers a full shutdown.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DaemonStateStore } from "../daemon/state.ts";
import { configDir } from "../config.ts";
import { pathExists, resolveMcpLaunch, whichSync } from "../runtime.ts";
import {
  evaluateDue,
  isReflectRunning,
  loadReflectState,
  readSessionRecords,
  REFLECT_HOUR,
  reflectPaths,
  SHADOW_NIGHTS_REQUIRED,
} from "./reflect.ts";

const execFileAsync = promisify(execFile);

export const LAUNCHD_LABEL = "com.ai-mcp-brain.reflect";

export function launchdPlistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type LaunchdPlistInput = {
  label: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  hour: number;
  minute: number;
  logPath: string;
};

/** Pure builder, so tests can check the plist without touching launchd. */
export function buildLaunchdPlist(input: LaunchdPlistInput): string {
  const argv = [input.command, ...input.args].map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const env = Object.entries(input.env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argv}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(input.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${input.hour}</integer>
    <key>Minute</key>
    <integer>${input.minute}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(input.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(input.logPath)}</string>
</dict>
</plist>
`;
}

function uid(): number {
  return process.getuid?.() ?? 0;
}

export async function isLaunchdInstalled(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await execFileAsync("launchctl", ["print", `gui/${uid()}/${LAUNCHD_LABEL}`], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

function cliLaunch(vaultPath: string) {
  const repoRoot = configDir();
  return resolveMcpLaunch(repoRoot, join(repoRoot, "src", "cli.ts"), vaultPath);
}

export async function installLaunchd(vaultPath: string): Promise<{ plistPath: string; claudeBin: string }> {
  if (process.platform !== "darwin") {
    throw new Error("The launchd job is macOS only. Use the next-open catch-up, or schedule `brain reflect run` yourself.");
  }
  const claudeBin = process.env.BRAIN_CLAUDE_BIN?.trim() || whichSync("claude");
  if (!claudeBin) {
    throw new Error("`claude` was not found on PATH. Install Claude Code or set BRAIN_CLAUDE_BIN.");
  }

  const launch = cliLaunch(vaultPath);
  const pathDirs = new Set<string>([
    dirname(claudeBin),
    dirname(launch.command),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]);
  const paths = reflectPaths(vaultPath);
  const plistPath = launchdPlistPath();
  const plist = buildLaunchdPlist({
    label: LAUNCHD_LABEL,
    command: launch.command,
    args: [...launch.args, "reflect", "run", "--reason", "launchd"],
    cwd: launch.cwd,
    env: {
      ...launch.env,
      HOME: homedir(),
      PATH: [...pathDirs].join(":"),
      BRAIN_CLAUDE_BIN: claudeBin,
    },
    hour: REFLECT_HOUR,
    minute: 0,
    logPath: paths.launchdLog,
  });

  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(paths.dir, { recursive: true });
  await writeFile(plistPath, plist, "utf8");
  await execFileAsync("launchctl", ["bootout", `gui/${uid()}/${LAUNCHD_LABEL}`], { timeout: 10_000 }).catch(() => {
    /* not loaded yet */
  });
  await execFileAsync("launchctl", ["bootstrap", `gui/${uid()}`, plistPath], { timeout: 10_000 });
  return { plistPath, claudeBin };
}

export async function uninstallLaunchd(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  await execFileAsync("launchctl", ["bootout", `gui/${uid()}/${LAUNCHD_LABEL}`], { timeout: 10_000 }).catch(() => {
    /* not loaded */
  });
  const plistPath = launchdPlistPath();
  const existed = await pathExists(plistPath);
  await rm(plistPath, { force: true });
  return existed;
}

export type CatchupOutcome = "started" | "not-due" | "running";

/**
 * Called from the SessionStart hook. Fast and silent: decide, then start the run detached.
 * Skipped when this process is itself a reflection child, so the nightly model call cannot
 * trigger another run.
 */
export async function maybeStartCatchup(vaultPath: string, now = new Date()): Promise<CatchupOutcome> {
  if (process.env.BRAIN_REFLECT_CHILD === "1") return "not-due";
  if (await isReflectRunning(vaultPath)) return "running";
  const decision = evaluateDue(await loadReflectState(vaultPath), now);
  if (!decision.due) return "not-due";

  const launch = cliLaunch(vaultPath);
  const child = spawn(launch.command, [...launch.args, "reflect", "run", "--reason", "catchup"], {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env },
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => {
    /* fail open: the hook must never block a session */
  });
  child.unref();
  return "started";
}

export async function formatReflectStatus(vaultPath: string, store: DaemonStateStore): Promise<string> {
  const now = new Date();
  const state = await loadReflectState(vaultPath);
  const paths = reflectPaths(vaultPath);
  const due = evaluateDue(state, now);
  const sessions = await readSessionRecords(vaultPath);
  const unseen = sessions.filter((s) => !state.processed[s.session]).length;
  const pending = store.listPendingMemories({ status: "pending", limit: 1000 }).length;
  const installed = await isLaunchdInstalled();
  const running = await isReflectRunning(vaultPath);
  const shadow = state.autoApprove
    ? "on"
    : `off (shadow night ${state.shadowNights}/${SHADOW_NIGHTS_REQUIRED}; enable with \`brain reflect auto-approve on\`)`;

  return [
    "Session reflection status",
    `  Schedule:        daily ${String(REFLECT_HOUR).padStart(2, "0")}:00 local; launchd job ${installed ? "installed" : "NOT installed (run `brain reflect install-launchd`)"}`,
    `  Catch-up:        ${due.due ? "due now (starts on next session open)" : "not due"} - ${due.reason}`,
    `  Running now:     ${running ? "yes" : "no"}`,
    `  Last attempt:    ${state.lastAttemptAt ?? "never"}`,
    `  Last success:    ${state.lastSuccessAt ?? "never"}`,
    `  Last status:     ${state.lastStatus ?? "n/a"}${state.lastError ? ` (${state.lastError})` : ""}`,
    `  Sessions logged: ${sessions.length} (${unseen} not yet reflected on)`,
    `  Pending queue:   ${pending}`,
    `  Auto-approve:    ${shadow}`,
    `  State dir:       ${paths.dir}`,
    `  Run log:         ${paths.log}`,
    `  Digests:         ${paths.digests}`,
    `  launchd log:     ${paths.launchdLog}`,
  ].join("\n");
}
