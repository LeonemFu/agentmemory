import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  KIMI_HOOK_EVENTS,
  buildKimiHookRecords,
  renderKimiHooksToml,
  mergeKimiHooksIntoToml,
  stripAgentmemoryRegion,
  hasAgentmemoryHooks,
} from "../src/cli/connect/kimi-hooks.js";

const PLUGIN_ROOT = resolve(__dirname, "..", "plugin");
const START_SENTINEL_PREFIX = "# >>> agentmemory hooks";

// The 10 lifecycle events agentmemory wires into Kimi (TaskCompleted and
// Notification from the shared hook set are intentionally excluded).
const EXPECTED_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
];

describe("kimi-hooks: buildKimiHookRecords", () => {
  it("emits exactly the 10 expected lifecycle events", () => {
    const records = buildKimiHookRecords(PLUGIN_ROOT);
    expect(records.map((r) => r.event).sort()).toEqual(
      [...EXPECTED_EVENTS].sort(),
    );
  });

  it("only emits events Kimi actually supports (never bricks config.toml)", () => {
    const records = buildKimiHookRecords(PLUGIN_ROOT);
    for (const record of records) {
      expect(KIMI_HOOK_EVENTS.has(record.event)).toBe(true);
    }
  });

  it("excludes TaskCompleted and Notification", () => {
    const events = buildKimiHookRecords(PLUGIN_ROOT).map((r) => r.event);
    expect(events).not.toContain("TaskCompleted");
    expect(events).not.toContain("Notification");
  });

  it("rewrites ${CLAUDE_PLUGIN_ROOT} to an absolute scripts path", () => {
    const records = buildKimiHookRecords(PLUGIN_ROOT);
    for (const record of records) {
      expect(record.command).not.toContain("${CLAUDE_PLUGIN_ROOT}");
      expect(record.command).toContain(`${PLUGIN_ROOT}/scripts/`);
    }
  });

  it("preserves the PreToolUse matcher", () => {
    const preToolUse = buildKimiHookRecords(PLUGIN_ROOT).find(
      (r) => r.event === "PreToolUse",
    );
    expect(preToolUse?.matcher).toBe("Edit|Write|Read|Glob|Grep");
  });
});

describe("kimi-hooks: renderKimiHooksToml", () => {
  it("wraps [[hooks]] blocks in sentinel comments", () => {
    const toml = renderKimiHooksToml(buildKimiHookRecords(PLUGIN_ROOT));
    expect(toml).toContain(START_SENTINEL_PREFIX);
    expect(toml).toContain("# <<< agentmemory hooks <<<");
    expect((toml.match(/\[\[hooks\]\]/g) ?? []).length).toBe(
      EXPECTED_EVENTS.length,
    );
  });

  it("every emitted event name parses back into KIMI_HOOK_EVENTS", () => {
    const toml = renderKimiHooksToml(buildKimiHookRecords(PLUGIN_ROOT));
    const events = [...toml.matchAll(/event = "([^"]+)"/g)].map((m) => m[1]);
    expect(events.length).toBe(EXPECTED_EVENTS.length);
    for (const event of events) {
      expect(KIMI_HOOK_EVENTS.has(event!)).toBe(true);
    }
  });
});

describe("kimi-hooks: mergeKimiHooksIntoToml", () => {
  it("creates a region from empty input", () => {
    const merged = mergeKimiHooksIntoToml("", PLUGIN_ROOT);
    expect(hasAgentmemoryHooks(merged)).toBe(true);
    expect(merged.trimEnd().endsWith("# <<< agentmemory hooks <<<")).toBe(true);
  });

  it("preserves the user's existing TOML and their own [[hooks]]", () => {
    const userToml = [
      "[model]",
      'name = "kimi-k2"',
      "",
      "[[hooks]]",
      'event = "PreToolUse"',
      'matcher = "Bash"',
      'command = "echo user-owned"',
      "",
    ].join("\n");
    const merged = mergeKimiHooksIntoToml(userToml, PLUGIN_ROOT);
    expect(merged).toContain("[model]");
    expect(merged).toContain('name = "kimi-k2"');
    expect(merged).toContain('command = "echo user-owned"');
    expect(hasAgentmemoryHooks(merged)).toBe(true);
  });

  it("is idempotent — re-merging does not duplicate the region", () => {
    const once = mergeKimiHooksIntoToml("", PLUGIN_ROOT);
    const twice = mergeKimiHooksIntoToml(once, PLUGIN_ROOT);
    const count = (twice.match(new RegExp(START_SENTINEL_PREFIX, "g")) ?? [])
      .length;
    expect(count).toBe(1);
    expect(twice).toBe(once);
  });

  it("strips a prior region cleanly, leaving user content intact", () => {
    const userToml = '[model]\nname = "kimi-k2"\n';
    const merged = mergeKimiHooksIntoToml(userToml, PLUGIN_ROOT);
    const stripped = stripAgentmemoryRegion(merged);
    expect(hasAgentmemoryHooks(stripped)).toBe(false);
    expect(stripped).toContain('name = "kimi-k2"');
  });
});

describe("connect: Kimi Code adapter", () => {
  let home: string;
  const ORIG_HOME = process.env["HOME"];
  const ORIG_KIMI = process.env["KIMI_CODE_HOME"];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "am-kimi-"));
    vi.resetModules();
    process.env["KIMI_CODE_HOME"] = join(home, ".kimi-code");
  });
  afterEach(() => {
    if (ORIG_HOME === undefined) delete process.env["HOME"];
    else process.env["HOME"] = ORIG_HOME;
    if (ORIG_KIMI === undefined) delete process.env["KIMI_CODE_HOME"];
    else process.env["KIMI_CODE_HOME"] = ORIG_KIMI;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when the Kimi home is absent", async () => {
    const { adapter } = await import("../src/cli/connect/kimi.js");
    expect(adapter.detect()).toBe(false);
  });

  it("is registered in the connect ADAPTERS list", async () => {
    const { knownAgents } = await import("../src/cli/connect/index.js");
    expect(knownAgents()).toContain("kimi");
  });

  it("writes mcpServers.agentmemory to mcp.json and [[hooks]] to config.toml", async () => {
    const kimiHome = join(home, ".kimi-code");
    mkdirSync(kimiHome, { recursive: true });
    const { adapter } = await import("../src/cli/connect/kimi.js");
    expect(adapter.detect()).toBe(true);

    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");

    const mcp = JSON.parse(readFileSync(join(kimiHome, "mcp.json"), "utf-8"));
    expect(mcp.mcpServers.agentmemory.command).toBe("npx");
    expect(mcp.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    expect(mcp.mcpServers.agentmemory.env.AGENTMEMORY_URL).toMatch(
      /\$\{AGENTMEMORY_URL:-/,
    );

    const toml = readFileSync(join(kimiHome, "config.toml"), "utf-8");
    expect(hasAgentmemoryHooks(toml)).toBe(true);
    const events = [...toml.matchAll(/event = "([^"]+)"/g)].map((m) => m[1]);
    expect(events.length).toBe(EXPECTED_EVENTS.length);
    for (const event of events) {
      expect(KIMI_HOOK_EVENTS.has(event!)).toBe(true);
    }
    expect(toml).toContain(`${PLUGIN_ROOT}/scripts/session-start.mjs`);
  });

  it("reports already-wired on a second run without --force", async () => {
    const kimiHome = join(home, ".kimi-code");
    mkdirSync(kimiHome, { recursive: true });
    const { adapter } = await import("../src/cli/connect/kimi.js");
    await adapter.install({ dryRun: false, force: false });
    const second = await adapter.install({ dryRun: false, force: false });
    expect(second.kind).toBe("already-wired");

    const toml = readFileSync(join(kimiHome, "config.toml"), "utf-8");
    const count = (toml.match(new RegExp(START_SENTINEL_PREFIX, "g")) ?? [])
      .length;
    expect(count).toBe(1);
  });

  it("preserves unrelated user config.toml on install", async () => {
    const kimiHome = join(home, ".kimi-code");
    mkdirSync(kimiHome, { recursive: true });
    writeFileSync(
      join(kimiHome, "config.toml"),
      '[model]\nname = "kimi-k2"\n',
      "utf-8",
    );
    const { adapter } = await import("../src/cli/connect/kimi.js");
    await adapter.install({ dryRun: false, force: false });
    const toml = readFileSync(join(kimiHome, "config.toml"), "utf-8");
    expect(toml).toContain('name = "kimi-k2"');
    expect(hasAgentmemoryHooks(toml)).toBe(true);
  });
});
