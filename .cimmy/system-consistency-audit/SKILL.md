---
name: System consistency audit
description: Find contradictions and design holes in Hem Vault (policy, MCP, templates, docs) that cause hallucinated memory or wasted agent turns.
enabled: true
mode: report
schedule: "0 2 * * 0"
timezone: UTC
timeout_minutes: 30
notify: findings
outputs:
  report: report.md
---

Find places where this repo's own instructions would make an agent invent facts or waste turns.

Compare the memory policy (`templates/prompts/`), the MCP tools (`src/mcp/server.ts`, `src/vault.ts`), the vault templates (`templates/vault/`) and the docs (`docs/`, `README.md`, `INSTALL.md`). Follow one agent through a task, from starting work to saving what it learned, and note where:

- two places disagree on how to search, read, write or choose a scope
- something is promised but no tool does it
- the same rule is repeated in different words
- following the instructions costs extra tool calls

For each finding give the severity, both file paths with a quote from each, how an agent would go wrong, and a one-line fix. Skip style nits, and skip Orchesto unless it conflicts with the memory policy.

Write the report to `/work/out/report.md`, summary first. If nothing important is wrong, say so. Don't edit files, push or open PRs.
