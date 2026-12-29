# Guide: Orchesto

## Setup

**Skill-only (no vault)**

```bash
npx skills add SayarB/ai-mcp-brain --skill orchesto -g
npx skills update orchesto -g
```

Use **`-g`**. That writes user-global skill dirs (`~/.cursor/skills/orchesto`, etc.), not a product repo.

**Hem Vault**

Prerequisites: ai-mcp-brain installed via [`INSTALL.md`](../../INSTALL.md). Orchesto pack + vault persona safe-sync are included. MCP is optional for running the skill.

No separate **setup orchesto** prompt is required for day-to-day use.

| Harness | Global skill directory |
|---------|------------------------|
| Cursor | `~/.cursor/skills/orchesto/` |
| Zed / Codex-style | `~/.agents/skills/orchesto/` |
| Claude Code | `~/.claude/skills/orchesto/` |

Update after you **pull this clone**: `npm run brain -- inject`. `git pull` alone does **not** update Obsidian. After **push**, `scripts/restart-mcp.sh` (post-push hook) runs inject then restarts MCP.

In chat: **sync orchesto** / **update orchesto personas** / **setup orchesto** → agent follows vault `workflows/global/setup-orchesto.md` (prefer inject from the clone).

## Update

1. Say **update orchesto** / **sync orchesto** (skill `orchesto-update`)
2. Agent runs `npm run brain -- orchesto-update` from the **ai-mcp-brain clone** (not the product repo)
3. Packs refresh; unmodified vault personas take upstream; local persona edits are skipped
4. Reload the editor if the next skill load looks stale

## Remove

1. Say **remove orchesto** / **uninstall orchesto skill** (skill `orchesto-remove`)
2. Agent runs `npm run brain -- orchesto-remove` from the clone
3. Global `orchesto`, `orchesto-update`, and `orchesto-remove` dirs are deleted; vault personas and `.plans/` stay
4. Reload the editor so they drop from the skills list

## Ship a feature

1. Ask for the feature (skill may match without saying “run orchesto”)  
2. Answer the PRD gate: *Does this feature need a PRD / CPO pass?*  
3. If yes: review `prd.md` and the CPO's short summary; approve or reject for revise  
4. Architect: small ask → root `plan.md` + `validations.md`. Large ask may **suggest capability phases**; if you agree, every phase folder is written in one sitting (`phases.md` + `<NN>-<slug>/plan.md` + `validations.md`)  
5. Approve the **current** plan/validations (phase 1 first when phased). That approval is the go to build **that** phase (or the unphased feature)  
6. Implementor → reviewer against that contract (reviewer also checks extras vs the plan); up to **3** fix rounds **per phase** if `changes_required`  
7. On review `pass` with later phases remaining: **stop**. Approve the next phase’s plan when you want it built. Do not expect auto-start  
8. Read the coordinator summary when the last phase (or unphased feature) passes  

## Brainstorm

1. Say **brainstorm** / seat **brainstormer** / talk through an idea  
2. It assumes sensible defaults for **soft** calls (labeled, with why) instead of grilling you. **Critical** decisions (how the product works, stack / infra, architecture / data, anything that changes effort a lot or is hard to undo) are never assumed: it asks you with its recommendation, so you can say yes or suggest something else. It won't proceed until every critical decision is confirmed, and CPO / architect follow the same rule.  
   Before moving on, it checks for open questions and unconfirmed proposals. If any are left, it lists them, and you either answer each one or say who decides it later (you or the architect). On a **large app** it maps parts and goes deep on the ones you pick.  
3. Say **ask me clarifying questions** (or *probe this*, *what's still open?*) and it lists every open question first, then goes through them **one at a time**, with its recommendation. Each is settled before the next.  
4. It brings ideas you haven't thought of, and says so once if you're heading the wrong way.  
5. `.plans/<slug>/brainstorm.md` stays current as you talk. On proceed-yes: Orchesto (PRD ask if unanswered)  
6. On abort: stay in seat; no CPO/architect  

Brainstormer is never auto-offered.

## Audit (standalone)

1. Say **audit** a repo/path/feature (or seat **auditor**)  
2. Agent writes `.audits/<scope-slug>/report.md`  
3. Ensure `.audits/` is gitignored  
4. Report-first — not an Orchesto fix loop  

## When not to use Orchesto

- Tiny one-off edits  
- A lone PR review → `resolve_action action=pr-review` (or seat reviewer only if you ask)  
- Whole-repo vulnerability hunts as part of shipping → use **auditor**  
- Skipping approval gates “because the ask was build X”  
- Letting an agent auto-start the next capability phase after review `pass`  

## Related

- [Orchesto feature](../features/orchesto.md)  
- Vault: `workflows/global/setup-orchesto.md`  
- Canonical pack: [`skills/orchesto/`](../../skills/orchesto/), plus `orchesto-update/` and `orchesto-remove/`
