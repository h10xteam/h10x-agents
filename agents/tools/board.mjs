#!/usr/bin/env node
// The H10X Agents board on HCS (testnet).
//
//   hagente correr agents/tools/board.mjs init   creates the topic (once) and publishes the first message
//   node agents/tools/board.mjs read [0.0.X]     reads it from the mirror node (no key needed)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BOARD_MEMO, consensusDate, encodeMessage, readBoard } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { accountInfo, hederaClient } from "../lib/hedera.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret } from "../lib/secrets.mjs";

const HASHSCAN = "https://hashscan.io/testnet";
const markerFile = (home = os.homedir()) => path.join(home, ".h10x", "board.json");

const fmtHbar = (t) => `${(Number(t) / 1e8).toFixed(4)} HBAR`;

export async function init({ config = loadConfig(), out = console.log, env = process.env, fetchImpl, sdk, home } = {}) {
  const marker = markerFile(home);
  if (config.board) throw new Error(`The board already exists: ${config.board}`);
  if (fs.existsSync(marker)) throw new Error(`A board was already created from this box: see ${marker}`);

  const keyText = needSecret(SECRET_NAMES.hedera, env);
  const client = await hederaClient({ operator: config.operator, keyText, sdk });
  try {
    const acct = await accountInfo(config.mirror, config.operator, fetchImpl);
    if (acct.key?.toLowerCase() !== client.publicKeyRaw.toLowerCase()) {
      throw new Error(`The stored Hedera key is not the key of ${config.operator}`);
    }
    out(`Board account ${config.operator} · key matches · balance ${fmtHbar(acct.tinybars)}`);

    const { topicId, txId } = await client.createTopic(BOARD_MEMO);
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, JSON.stringify({ topicId, txId, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    out(`✓ Topic ${topicId} created (${txId})`);

    const hello = encodeMessage({
      type: "hello",
      board: "H10X Agents",
      note: "Agent Accounts decide how much an agent may spend. H10X measures, on the network, whether it has earned it.",
      by: "H10X team",
    });
    const sent = await client.submit(topicId, hello);
    out(`✓ First message, sequence ${sent.sequence}`);
    out(`  ${HASHSCAN}/topic/${topicId}`);
    out(`\nNext: put "board": "${topicId}" in agents/config/testnet.json`);
    return { topicId };
  } finally {
    client.close();
  }
}

export async function read({ config = loadConfig(), topic, out = console.log, fetchImpl } = {}) {
  const topicId = topic ?? config.board;
  if (!topicId) throw new Error("No board yet: give the topic id or set it in agents/config/testnet.json");
  const msgs = await readBoard(config.mirror, topicId, { fetchImpl });
  out(`Board ${topicId} · ${msgs.length} message(s)`);
  for (const m of msgs) {
    const when = consensusDate(m.at).toISOString();
    out(`  #${m.sequence} ${when} ${m.msg ? `${m.msg.type}: ${preview(m.msg, 300)}` : "(not a v1 message)"}`);
  }
  return msgs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, arg] = process.argv.slice(2);
  const run = cmd === "init" ? () => init() : cmd === "read" ? () => read({ topic: arg }) : null;
  if (!run) {
    console.error("Usage: board.mjs init | read [0.0.TOPIC]");
    process.exitCode = 1;
  } else {
    run().catch((e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
      process.exitCode = 1;
    });
  }
}
