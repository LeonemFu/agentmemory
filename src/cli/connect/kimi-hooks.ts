import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findPluginRoot } from "./codex-hooks.js";

/**
 * Kimi Code hooks live ONLY in `~/.kimi-code/config.toml` as `[[hooks]]`
 * array-of-tables. Unlike Claude Code and Codex, a Kimi plugin manifest
 * cannot register hooks — the plugin loader ignores the `hooks` field — so
 * `agentmemory connect kimi` is the only way to wire lifecycle capture.
 *
 * This module reads the bundled `plugin/hooks/hooks.kimi.json` (Claude-nested
 * shape, shared with the other hosts), flattens it into Kimi's flat hook
 * records, and renders them as a `[[hooks]]` region delimited by sentinel
 * comments so re-install is idempotent and the user's own TOML (including
 * their own `[[hooks]]`) is never touched.
 */

export { findPluginRoot };

/**
 * Kimi's fixed hook event enum (kimi-code
 * `packages/agent-core/src/session/hooks/types.ts` HOOK_EVENT_TYPES).
 *
 * CRITICAL: Kimi rejects the ENTIRE `config.toml` if any `[[hooks]]` entry
 * names an event outside this set. The renderer hard-filters against it so a
 * stray event name in the bundled manifest can never brick a user's config.
 */
export const KIMI_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "SessionStart",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Notification",
]);

const START_SENTINEL =
  "# >>> agentmemory hooks (managed by `agentmemory connect kimi`) >>>";
// Match on a stable prefix so future tweaks to the trailing copy still strip.
const START_SENTINEL_PREFIX = "# >>> agentmemory hooks";
const END_SENTINEL = "# <<< agentmemory hooks <<<";

type HookHandler = { type: string; command: string };
type HookEntry = { matcher?: string; hooks: HookHandler[] };
type HookManifest = { hooks: Record<string, HookEntry[]> };

export type KimiHookRecord = {
  event: string;
  matcher?: string;
  command: string;
};

/**
 * Read the bundled manifest and flatten event -> entries -> handlers into
 * flat Kimi hook records, rewriting `${CLAUDE_PLUGIN_ROOT}` to the absolute
 * plugin path (Kimi runs hook commands via `sh -c` with no plugin-root env).
 * Events outside {@link KIMI_HOOK_EVENTS} are dropped defensively.
 */
export function buildKimiHookRecords(
  pluginRoot: string,
  manifestFile = "hooks.kimi.json",
): KimiHookRecord[] {
  const manifestPath = join(pluginRoot, "hooks", manifestFile);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as HookManifest;
  const records: KimiHookRecord[] = [];

  for (const [event, entries] of Object.entries(manifest.hooks)) {
    if (!KIMI_HOOK_EVENTS.has(event)) continue;
    for (const entry of entries) {
      for (const handler of entry.hooks) {
        const command = handler.command.replace(
          /\$\{CLAUDE_PLUGIN_ROOT\}/g,
          pluginRoot,
        );
        const record: KimiHookRecord = { event, command };
        if (entry.matcher !== undefined) record.matcher = entry.matcher;
        records.push(record);
      }
    }
  }

  return records;
}

/** Escape a string for a TOML basic (double-quoted) string value. */
function tomlBasicString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Render flat hook records into the sentinel-delimited `[[hooks]]` region.
 * No `timeout` is emitted — Kimi defaults to 30s, which is well above the
 * sub-second self-exit of the bundled fire-and-forget hook scripts.
 */
export function renderKimiHooksToml(records: KimiHookRecord[]): string {
  const blocks = records.map((record) => {
    const lines = ["[[hooks]]", `event = ${tomlBasicString(record.event)}`];
    if (record.matcher !== undefined) {
      lines.push(`matcher = ${tomlBasicString(record.matcher)}`);
    }
    lines.push(`command = ${tomlBasicString(record.command)}`);
    return lines.join("\n");
  });
  return [START_SENTINEL, ...blocks, END_SENTINEL].join("\n\n");
}

/** True when a previous agentmemory hooks region is present. */
export function hasAgentmemoryHooks(toml: string): boolean {
  return toml.includes(START_SENTINEL_PREFIX);
}

/**
 * Remove a previously-written agentmemory region (sentinel start through
 * sentinel end, inclusive). Everything outside the sentinels — including the
 * user's own `[[hooks]]` and unrelated config — is preserved verbatim.
 */
export function stripAgentmemoryRegion(toml: string): string {
  const lines = toml.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (!skipping && line.startsWith(START_SENTINEL_PREFIX)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.trim() === END_SENTINEL) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Produce the next `config.toml` content: the user's existing TOML (minus any
 * prior agentmemory region) followed by a freshly-rendered region. Idempotent
 * — running it twice yields the same output.
 */
export function mergeKimiHooksIntoToml(
  existing: string,
  pluginRoot: string,
): string {
  const stripped = stripAgentmemoryRegion(existing).replace(/\s+$/, "");
  const region = renderKimiHooksToml(buildKimiHookRecords(pluginRoot));
  if (stripped.length === 0) return `${region}\n`;
  return `${stripped}\n\n${region}\n`;
}
