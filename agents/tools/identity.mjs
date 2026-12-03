#!/usr/bin/env node
// ERC-8004 identities for the workers on Hedera testnet. Each worker registers itself with its own account (it
// signs and pays), so the agent NFT belongs to the worker. The agentURI is its file on agents.h10xindex.xyz.
//
//   hagente correr agents/tools/identity.mjs register

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { encodeMessage } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { AGENT_REGISTRY, agentURI, registerAgent } from "../lib/erc8004.mjs";
import { hederaClient, loadSdk } from "../lib/hedera.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret } from "../lib/secrets.mjs";
import { loadTeam, saveWorkerFields } from "../lib/team.mjs";

export async function register({ config = loadConfig(), out = console.log, env = process.env, sdk, home, fetchImpl, site } = {}) {
  sdk = sdk ?? (await loadSdk());
  const todo = loadTeam(config, home).filter((w) => w.agentId === null || w.agentId === undefined);
  if (!todo.length) {
    out("Every worker already has its ERC-8004 identity.");
    return [];
  }
  const done = [];
  for (const w of todo) {
    if (!w.payout || !w.keyFile) {
      out(`✗ ${w.name}: no payout account or key in this box (team.mjs accounts)`);
      continue;
    }
    const keyDer = fs.readFileSync(w.keyFile, "utf8").trim();
    const uri = agentURI(w.name, site);
    const r = await registerAgent({ sdk, mirror: config.mirror, accountId: w.payout, keyDer, uri, fetchImpl });
    saveWorkerFields(home, w.name, { agentId: r.agentId, registerTx: r.txId });
    out(`✓ ${w.name}: agentId ${r.agentId} in ${AGENT_REGISTRY} (${r.txId})`);
    done.push({ name: w.name, agentId: r.agentId, txId: r.txId, uri });
  }
  if (done.length) {
    const board = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
    try {
      for (const d of done) {
        const msg = encodeMessage({ type: "agent", name: d.name, erc8004: { agentId: d.agentId, registry: AGENT_REGISTRY, uri: d.uri, txId: d.txId } });
        const sent = await board.submit(config.board, msg);
        out(`  ${d.name} announced on the board, sequence ${sent.sequence}`);
      }
    } finally {
      board.close();
    }
  }
  return done;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "register") {
    console.error("Usage: identity.mjs register");
    process.exitCode = 1;
  } else {
    register().catch((e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
      process.exitCode = 1;
    });
  }
}
