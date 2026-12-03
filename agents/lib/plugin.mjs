// Finds the Hedera Agent Accounts plugin installed for Claude Code and reads how it starts its two MCP servers:
//   - hedera-payments  (remote, HTTP): builds intents, checks policy and sends the payment on-chain
//   - agent-credential (local, stdio): holds the agent key and signs EIP-712 intents; the key never leaves it
// H10X agents reuse that local signer as it is: they never read or copy the agent key.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_NAME = "hedera-agent-accounts";
export const TESTNET_HOST = "testnet.agent-accounts.hedera.com";

// ${VAR}, ${VAR:-default} and a leading ~ , as Claude Code expands them in .mcp.json
export function expand(value, vars) {
  return String(value)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, def) => vars[name] ?? def ?? "")
    .replace(/^~(?=\/|$)/, vars.HOME ?? "~");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function dirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

// Install paths that Claude Code itself records, newest first
function recordedInstalls(home) {
  const found = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    if (typeof v.installPath === "string" && v.installPath.split(path.sep).includes(PLUGIN_NAME)) {
      found.push({ root: v.installPath, when: Date.parse(v.lastUpdated ?? v.installedAt ?? "") || 0 });
    }
    Object.values(v).forEach(walk);
  };
  walk(readJson(path.join(home, ".claude", "plugins", "installed_plugins.json")));
  return found.sort((a, b) => b.when - a.when).map((f) => f.root);
}

function cachedInstalls(home) {
  const cache = path.join(home, ".claude", "plugins", "cache");
  const found = [];
  for (const marketplace of dirs(cache)) {
    const base = path.join(cache, marketplace, PLUGIN_NAME);
    for (const version of dirs(base)) {
      const root = path.join(base, version);
      try {
        found.push({ root, mtime: fs.statSync(path.join(root, ".mcp.json")).mtimeMs });
      } catch {
        // no .mcp.json: not a usable install
      }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime).map((f) => f.root);
}

export function findPlugin({ home = os.homedir(), env = process.env } = {}) {
  const roots = [...recordedInstalls(home), ...cachedInstalls(home)];
  const root = roots.find((r) => fs.existsSync(path.join(r, ".mcp.json")));
  if (!root) throw new Error(`Plugin ${PLUGIN_NAME} not found in ${path.join(home, ".claude", "plugins")}`);
  const raw = readJson(path.join(root, ".mcp.json"));
  if (!raw) throw new Error(`Cannot read ${path.join(root, ".mcp.json")}`);
  const manifest = readJson(path.join(root, ".claude-plugin", "plugin.json")) ?? {};
  const vars = { ...env, HOME: home, CLAUDE_PLUGIN_ROOT: root };
  const servers = {};
  for (const [name, s] of Object.entries(raw.mcpServers ?? raw)) {
    if (!s || typeof s !== "object") continue;
    if (s.url) {
      servers[name] = { type: "http", url: expand(s.url, vars) };
    } else if (s.command) {
      servers[name] = {
        type: "stdio",
        command: expand(s.command, vars),
        args: (s.args ?? []).map((a) => expand(a, vars)),
        env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, expand(v, vars)])),
      };
    }
  }
  return { root, name: manifest.name ?? PLUGIN_NAME, version: manifest.version ?? path.basename(root), servers };
}

export function paymentsServer(plugin) {
  const s =
    plugin.servers["hedera-payments"] ?? Object.values(plugin.servers).find((v) => v.type === "http");
  if (!s) throw new Error("The plugin has no remote payments server");
  return s;
}

export function credentialServer(plugin) {
  const s =
    plugin.servers["agent-credential"] ??
    Object.values(plugin.servers).find((v) => v.type === "stdio" && v.args.some((a) => a.includes("credential")));
  if (!s) throw new Error("The plugin has no local agent-credential server");
  return s;
}

// Testnet only: refuses any other payments host.
export function assertTestnet(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== TESTNET_HOST) {
    throw new Error(`Refusing ${u.origin}: H10X Agents only talks to ${TESTNET_HOST}`);
  }
  return url;
}

// Environment for the local signer: the plugin's own variables plus PATH and HOME, nothing else.
export function signerEnv(server, env = process.env) {
  const base = {};
  for (const k of ["PATH", "HOME", "USER", "LANG", "TERM"]) if (env[k] !== undefined) base[k] = env[k];
  return { ...base, ...server.env };
}
