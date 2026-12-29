---
name: orchesto-update
description: Use when the user says "update orchesto" or "sync orchesto".
---

Run `npm run brain -- orchesto-update` from the `ai-mcp-brain` clone and tell me what changed. If you're not in that repo, its path is the `cwd` of the `ai-mcp-brain` MCP server.

If git refuses, or a folder is "managed elsewhere", tell me and stop. Never stash, rebase or force. Remind me to reload the editor.
