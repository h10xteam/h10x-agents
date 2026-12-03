#!/usr/bin/env node
// Read-only probe of Hedera Agent Accounts from a plain program (no Claude Code):
//   1. finds the installed plugin and how it starts its servers
//   2. remote payments MCP: lists its tools
//   3. local signer MCP: lists its tools and the agent's public keys
//   4. asks the remote server which mandates those keys may use, with their limits and nonce
// It signs nothing and pays nothing. Output is redacted; a redacted copy is saved under ~/.h10x/.
//
//   node agents/tools/probe.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { connect, httpTransport, resultData, stdioTransport, toolSignature } from "../lib/mcp.mjs";
import { assertTestnet, credentialServer, findPlugin, paymentsServer, signerEnv } from "../lib/plugin.mjs";
import { preview, redact } from "../lib/redact.mjs";

const PUBKEY = /\b(?:0x)?(?:0[23][0-9a-fA-F]{64}|04[0-9a-fA-F]{128})\b/g;

// Public keys found anywhere in a tool's answer (compressed or uncompressed secp256k1)
export function publicKeysIn(data) {
  const found = new Set();
  const walk = (v) => {
    if (typeof v === "string") {
      for (const m of v.match(PUBKEY) ?? []) found.add(m);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(data);
  return [...found];
}

// Arguments for resolve_agent_context from its own schema: the array argument gets the keys, `state` gets true
export function contextArgs(tool, keys) {
  const props = tool?.inputSchema?.properties ?? {};
  const args = {};
  for (const [name, schema] of Object.entries(props)) {
    if (schema?.type === "array") args[name] = keys;
    else if (name === "state" && (schema?.type === "boolean" || schema?.type === undefined)) args[name] = true;
  }
  return args;
}

export async function probe({ plugin, out = console.log, fetchImpl, allowAnyHost = false, saveDir } = {}) {
  const report = { at: new Date().toISOString() };
  let failures = 0;
  const step = async (title, fn) => {
    try {
      return await fn();
    } catch (e) {
      failures++;
      out(`  ✗ ${title}: ${preview(e.message, 600)}`);
      report[`error:${title}`] = redact(e.message);
      return undefined;
    }
  };

  out("H10X Agents · probe (read-only, testnet)");
  plugin = plugin ?? (await step("plugin", () => findPlugin()));
  if (!plugin) return { ok: false, report };
  out(`Plugin ${plugin.name} ${plugin.version}`);
  report.plugin = { name: plugin.name, version: plugin.version, root: plugin.root, servers: plugin.servers };

  // Remote payments server
  const pay = await step("remote server", async () => {
    const s = paymentsServer(plugin);
    if (!allowAnyHost) assertTestnet(s.url);
    const c = await connect(httpTransport(s.url, fetchImpl ? { fetchImpl } : {}));
    out(`\nRemote MCP ${s.url}`);
    out(`  server: ${c.serverInfo?.name ?? "?"} ${c.serverInfo?.version ?? ""} · protocol ${c.protocolVersion ?? "?"}`);
    return c;
  });
  let remoteTools = [];
  if (pay) {
    remoteTools = (await step("remote tools", () => pay.listTools())) ?? [];
    out(`  tools (${remoteTools.length}):`);
    for (const t of remoteTools) out(`    ${toolSignature(t)}`);
    report.remoteTools = remoteTools;
    if (remoteTools.some((t) => t.name === "get_capabilities")) {
      report.capabilities = redact(await step("get_capabilities", async () => resultData(await pay.callTool("get_capabilities"))));
    }
  }

  // Local signer (the plugin's own process; this program never reads the key files)
  const signer = await step("local signer", async () => {
    const s = credentialServer(plugin);
    const c = await connect(stdioTransport({ command: s.command, args: s.args, env: signerEnv(s) }));
    out(`\nLocal signer ${path.basename(s.args.at(-1) ?? s.command)}`);
    out(`  server: ${c.serverInfo?.name ?? "?"} ${c.serverInfo?.version ?? ""}`);
    return c;
  });
  let keys = [];
  if (signer) {
    const localTools = (await step("local tools", () => signer.listTools())) ?? [];
    out(`  tools (${localTools.length}):`);
    for (const t of localTools) out(`    ${toolSignature(t)}`);
    report.localTools = localTools;
    if (localTools.some((t) => t.name === "list-agent-keys")) {
      const listed = await step("list-agent-keys", async () => resultData(await signer.callTool("list-agent-keys", {})));
      if (listed !== undefined) {
        report.agentKeys = redact(listed);
        keys = publicKeysIn(listed);
        out(`\nAgent keys: ${preview(listed, 1_200)}`);
        out(`  public keys found: ${keys.length}`);
      }
    }
    await signer.close();
  }

  // Mandates those keys may use
  if (pay && keys.length) {
    const tool = remoteTools.find((t) => t.name === "resolve_agent_context");
    if (tool) {
      const args = contextArgs(tool, keys);
      const ctx = await step("resolve_agent_context", async () => resultData(await pay.callTool(tool.name, args)));
      if (ctx !== undefined) {
        report.agentContext = redact(ctx);
        out(`\nMandates and limits: ${preview(ctx, 2_500)}`);
      }
    }
  }
  if (pay) await pay.close();

  const dir = saveDir ?? path.join(os.homedir(), ".h10x");
  await step("save", () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `probe-${report.at.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify(redact(report), null, 2) + "\n", { mode: 0o600 });
    out(`\nRedacted copy: ${file}`);
  });
  out(failures ? `\n✗ ${failures} step(s) failed` : "\n✓ Probe complete. Nothing was signed or paid.");
  return { ok: failures === 0, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  probe().then(
    (r) => process.exit(r.ok ? 0 : 1),
    (e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 600)}`);
      process.exit(1);
    },
  );
}
