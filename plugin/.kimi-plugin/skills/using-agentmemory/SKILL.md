---
name: using-agentmemory
description: How and when to use agentmemory's persistent memory in Kimi Code. Loaded at session start so the agent knows it has cross-session memory and which MCP tools to reach for. Use whenever the user references past work ("what did we do", "recall", "remember", "last time") or makes a durable decision worth persisting.
---

# Using agentmemory in Kimi Code

This project has **agentmemory** wired in: a persistent, searchable memory of past
sessions (observations, decisions, preferences) that survives across Kimi Code
sessions. Lifecycle hooks capture what happens automatically; you read and write
memory through MCP tools.

## When to reach for memory

- The user references the past — "what did we do", "recall", "last time", "why did
  we pick X" — **search memory first** before answering from scratch.
- A durable decision, preference, or non-obvious fact is established — **save it** so
  the next session starts informed.
- You are about to re-explain architecture or re-discover a bug — check memory first.

## Tools

These are exposed by the `agentmemory` MCP server (wired by `agentmemory connect
kimi`). In Kimi Code they appear as `mcp__agentmemory__<tool>`:

- `mcp__agentmemory__memory_smart_search` — hybrid BM25 + vector + graph search over
  captured observations. Primary recall tool. Pass `query` and `limit: 10`.
- `mcp__agentmemory__memory_recall` — keyword search over past observations.
- `mcp__agentmemory__memory_save` — persist an insight, decision, or pattern.
- `mcp__agentmemory__memory_sessions` — list recent sessions.
- `mcp__agentmemory__memory_timeline` — chronological observations.

## Rules

- **Do not fabricate memories.** Only present what the tools actually return. If a
  search returns nothing, say so and suggest alternative search terms.
- If the `mcp__agentmemory__*` tools are missing, the MCP server is not connected:
  the user must run `agentmemory connect kimi` and start the memory server with
  `npx @agentmemory/agentmemory`, then open a new session (`/new`). Hooks and the MCP
  server are only picked up by new sessions.
- Memory capture (hooks) runs in the background — you do not call it manually.
