# Feature: Session reflection

## Overview

After a coding session ends, the durable parts (decisions, gotchas, standing preferences, non-obvious facts) should reach your memory without you writing them down. Session reflection does this in two steps: the session-end hook logs the session, and a nightly job reads the logged transcripts, asks a model what is worth keeping, stages it in the pending queue, and, once you turn it on, approves the safest items automatically.

Everything it does is written to a local state directory, so you can always check what happened and why.

## How it works

```
session ends ──► SessionEnd hook ──► brain capture --transcript-path …
                                      │  logs {session, cwd, transcript path} to sessions.jsonl
                                      │  stages today's commit subjects (as before)
                                      ▼
19:00 local ──► launchd job ─────► brain reflect run
(or next session start if missed)     │  reads each new transcript (conversation text only)
                                      │  asks `claude -p` for durable memories
                                      │  stages them in the pending queue
                                      │  shadow week: reports what it would auto-approve
                                      │  afterwards: auto-approves items that pass the filter
                                      │  runs `brain dream` (dry run until auto-approve is on)
                                      ▼
                                   digest + run log in the state directory
```

- **Project names.** Each session's working directory is mapped to a project name by the repo folder name, so every git worktree of one repo shares one project. `_meta/projects-index.md` overrides still win. The same mapping now feeds the session-start briefing.
- **Transcripts stay on your machine.** Only the conversation text (no tool output) goes to the `claude` CLI, the same provider your session already used. Candidates pass the secret scanner before they are staged.
- **No self-capture.** The job's own `claude -p` call sets `BRAIN_REFLECT_CHILD=1`, which makes the hooks do nothing.

## When it runs

1. **launchd, 19:00 local time (macOS).** Install with `brain reflect install-launchd`. If the Mac is asleep at 19:00, launchd runs the job when it wakes.
2. **Catch-up on next open.** The SessionStart hook runs `brain reflect catchup`. If the most recent 19:00 passed with no successful run (for example the laptop was off), it starts the run in the background. A failed attempt is not retried for an hour. A lock prevents two runs at once.

A run that finds nothing to reflect on still counts as that day's run.

## Auto-approve

Auto-approve is **off** until you turn it on, and it can only be turned on after 7 "shadow nights", nights where the job reported what it *would* approve without approving anything. Read those digests, then enable it with `brain reflect auto-approve on` (`--force` skips the 7-night wait).

An item is approved automatically only if all of these hold:

1. It came from a reflected transcript. Commit subjects never auto-approve.
2. Confidence is at least 0.85, with a stated reason it will matter later.
3. The model did not flag it as derivable from the repo, docs or git history (those are dropped before review).
4. Scope is `project`. Global items always wait for you.
5. It passes the secret scanner, is not a near-duplicate of an existing memory in the same project, and does not overlap an existing memory enough to suggest a conflict (those go to manual review).
6. At most 10 items per night.

Every auto-approved item is listed in the digest with its id. Remove one with `brain memory delete <memory-id>`, or replace it with `brain memory supersede`. Turn the whole thing off with `brain reflect auto-approve off`.

## Checking what is happening

```bash
npm run brain -- reflect status          # schedule, last run, queue size, auto-approve state, file paths
npm run brain -- reflect due             # exit 0 if a catch-up is owed
npm run brain -- reflect run --dry-run   # call the model and print a digest, write nothing
npm run brain -- reflect run             # run now (manual)
npm run brain -- pending list            # review staged candidates
```

State directory (next to the daemon state, outside the vault and git): `~/.cache/ai-mcp-brain/reflect-<id>/` (or under `$XDG_CACHE_HOME`; override with `BRAIN_REFLECT_DIR`).

| File | What it holds |
|------|----------------|
| `sessions.jsonl` | One line per ended session: id, working directory, transcript path, time |
| `state.json` | Last attempt and success, last error, sessions already reflected on, shadow-night count, auto-approve switch |
| `reflect.log` | One line per run start/end and per session error |
| `digests/YYYY-MM-DD.md` | Per run: sessions, staged items, what was (or would be) auto-approved, what stayed manual and why, dream summary |
| `launchd.log` | Output of the scheduled job |
| `run.lock` | Present only while a run is in progress |

## Setup and removal

```bash
npm run brain -- reflect install-launchd     # writes ~/Library/LaunchAgents/com.ai-mcp-brain.reflect.plist
npm run brain -- reflect uninstall-launchd
```

The hook template is `templates/hooks/claude/brain-hook.sh` (see its header for the settings snippet). Environment switches: `BRAIN_PASSIVE_CAPTURE=0` stops session logging, `BRAIN_REFLECT_CATCHUP=0` stops the next-open catch-up, `BRAIN_REFLECT_MODEL` picks the model for the nightly summary (default `sonnet`), `BRAIN_CLAUDE_BIN` points at the `claude` binary.

## Troubleshooting

- **`status` shows 0 sessions logged.** The SessionEnd hook is not installed, or the harness did not send `transcript_path`. Check `~/.claude/settings.json` for the hook and `BRAIN_PASSIVE_CAPTURE`.
- **Last status is `error`, mentioning `claude`.** The scheduled job could not run the `claude` CLI. Check `launchd.log`, that the binary path is right (`install-launchd` records it), and that Claude Code is signed in for that user. The catch-up retries on your next session after an hour.
- **Nothing was staged for a session.** Sessions with fewer than two user messages are skipped, and the model returns an empty list when nothing durable came up. The digest says which.
- **A session is being reflected on again.** A session is re-read only if its transcript grew by more than about 20 KB since the last pass. Duplicates of existing memories are dropped at staging.

## Limits

- The launchd job is macOS only. On other systems the next-open catch-up still works, or schedule `brain reflect run` yourself.
- Only Claude Code transcripts are read today. Other harnesses still log commit subjects.
- Candidate quality depends on the model and on the transcript. Treat the shadow week as the check on that.
