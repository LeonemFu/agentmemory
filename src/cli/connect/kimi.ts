import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import type { ConnectAdapter, ConnectOptions, ConnectResult } from "./types.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  logAlreadyWired,
  logBackup,
  logInstalled,
  readJsonSafe,
  writeJsonAtomic,
} from "./util.js";
import {
  findPluginRoot,
  hasAgentmemoryHooks,
  mergeKimiHooksIntoToml,
} from "./kimi-hooks.js";

// Kimi Code stores everything under ~/.kimi-code (overridable via
// KIMI_CODE_HOME). MCP servers live in mcp.json with the same
// `{ "mcpServers": { ... } }` shape agentmemory already ships; hooks live in
// config.toml. A Kimi plugin manifest cannot carry hooks, so this adapter
// wires BOTH surfaces — MCP for the tools, config.toml [[hooks]] for capture.
function kimiHome(): string {
  const override = process.env["KIMI_CODE_HOME"];
  if (override && override.trim()) return override.trim();
  return join(homedir(), ".kimi-code");
}

type KimiMcpEntry = typeof AGENTMEMORY_MCP_BLOCK;
type KimiMcpConfig = {
  mcpServers?: Record<string, KimiMcpEntry>;
  [key: string]: unknown;
};

function entryMatches(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  if (e["command"] !== "npx") return false;
  const args = Array.isArray(e["args"]) ? (e["args"] as string[]) : [];
  return args.includes("@agentmemory/mcp");
}

export const adapter: ConnectAdapter = {
  name: "kimi",
  displayName: "Kimi Code",
  docs: "https://github.com/rohitg00/agentmemory#works-with-every-agent",
  protocolNote:
    "→ Using MCP (~/.kimi-code/mcp.json) + lifecycle hooks (~/.kimi-code/config.toml). Kimi plugins can't carry hooks, so connect wires both.",

  detect(): boolean {
    return existsSync(kimiHome());
  },

  async install(opts: ConnectOptions): Promise<ConnectResult> {
    const mcp = installKimiMcp(opts);
    if (mcp.kind === "skipped") return mcp;

    const hooks = installKimiHooks(opts);
    if (hooks.kind === "skipped") {
      p.log.warn(
        `Kimi hooks step skipped: ${(hooks as { reason: string }).reason}. MCP wiring still applied.`,
      );
    }

    const mcpPath = join(kimiHome(), "mcp.json");
    if (mcp.kind === "already-wired" && hooks.kind === "already-wired") {
      return { kind: "already-wired", mutatedPath: mcpPath };
    }

    p.log.info(
      "Kimi loads MCP servers and hooks on a new session — run `/new` (or restart Kimi Code) to pick up agentmemory.",
    );
    return { kind: "installed", mutatedPath: mcpPath };
  },
};

/** Merge `mcpServers.agentmemory` into ~/.kimi-code/mcp.json. */
function installKimiMcp(opts: ConnectOptions): ConnectResult {
  const home = kimiHome();
  const mcpPath = join(home, "mcp.json");
  const existing = readJsonSafe<KimiMcpConfig>(mcpPath);
  const servers: Record<string, KimiMcpEntry> = {
    ...((existing?.mcpServers as Record<string, KimiMcpEntry>) ?? {}),
  };
  const alreadyHas = entryMatches(servers["agentmemory"]);

  if (alreadyHas && !opts.force) {
    logAlreadyWired("Kimi Code MCP", mcpPath);
    return { kind: "already-wired", mutatedPath: mcpPath };
  }

  if (opts.dryRun) {
    p.log.info(
      `[dry-run] Would ${alreadyHas ? "overwrite" : "add"} mcpServers.agentmemory in ${mcpPath}`,
    );
    return { kind: "installed", mutatedPath: mcpPath };
  }

  let backupPath: string | undefined;
  if (existsSync(mcpPath)) {
    backupPath = backupFile(mcpPath, "kimi-mcp");
    logBackup(backupPath);
  } else {
    mkdirSync(home, { recursive: true });
  }

  const next: KimiMcpConfig = { ...(existing ?? {}) };
  servers["agentmemory"] = AGENTMEMORY_MCP_BLOCK;
  next.mcpServers = servers;
  writeJsonAtomic(mcpPath, next);

  const verify = readJsonSafe<KimiMcpConfig>(mcpPath);
  if (!entryMatches(verify?.mcpServers?.["agentmemory"])) {
    p.log.error(
      `Verification failed: ${mcpPath} did not contain mcpServers.agentmemory after write.`,
    );
    return { kind: "skipped", reason: "mcp-verification-failed" };
  }

  logInstalled("Kimi Code MCP", mcpPath);
  return {
    kind: "installed",
    mutatedPath: mcpPath,
    ...(backupPath !== undefined && { backupPath }),
  };
}

/**
 * Write the agentmemory `[[hooks]]` region into ~/.kimi-code/config.toml with
 * absolute script paths. Idempotent: a previously-written region is replaced;
 * unrelated user config is preserved. Installed by default (Kimi has no
 * plugin-hook fallback), refreshed on `--force`.
 */
function installKimiHooks(opts: ConnectOptions): ConnectResult {
  let pluginRoot: string;
  try {
    pluginRoot = findPluginRoot();
  } catch (err) {
    return {
      kind: "skipped",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const home = kimiHome();
  const tomlPath = join(home, "config.toml");
  const existing = existsSync(tomlPath) ? readFileSync(tomlPath, "utf-8") : "";
  const wired = hasAgentmemoryHooks(existing);

  if (wired && !opts.force) {
    logAlreadyWired("Kimi Code hooks", tomlPath);
    return { kind: "already-wired", mutatedPath: tomlPath };
  }

  if (opts.dryRun) {
    p.log.info(
      `[dry-run] Would ${wired ? "refresh" : "add"} agentmemory [[hooks]] in ${tomlPath}`,
    );
    return { kind: "installed", mutatedPath: tomlPath };
  }

  let backupPath: string | undefined;
  if (existsSync(tomlPath)) {
    backupPath = backupFile(tomlPath, "kimi-config", "toml");
    logBackup(backupPath);
  } else {
    mkdirSync(home, { recursive: true });
  }

  const next = mergeKimiHooksIntoToml(existing, pluginRoot);
  writeFileSync(tomlPath, next, "utf-8");

  const verify = readFileSync(tomlPath, "utf-8");
  if (!hasAgentmemoryHooks(verify)) {
    p.log.error(
      `Verification failed: ${tomlPath} did not contain agentmemory [[hooks]] after write.`,
    );
    return { kind: "skipped", reason: "hooks-verification-failed" };
  }

  logInstalled("Kimi Code hooks", tomlPath);
  p.log.info(
    "User-scope hooks reference absolute paths under the bundled plugin/ dir. Re-run `agentmemory connect kimi --force` after upgrading agentmemory to refresh them.",
  );
  return {
    kind: "installed",
    mutatedPath: tomlPath,
    ...(backupPath !== undefined && { backupPath }),
  };
}
