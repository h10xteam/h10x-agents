#!/usr/bin/env node
// Gives each worker its own testnet account to be paid into (created and funded by the board account), and
// announces the worker on the board. The new keys stay in the box (~/.h10x/keys, mode 600) and are never printed.
//
//   hagente correr agents/tools/team.mjs accounts

import { pathToFileURL } from "node:url";
import { encodeMessage } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { hederaClient } from "../lib/hedera.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret } from "../lib/secrets.mjs";
import { loadTeam, saveWorkerAccount } from "../lib/team.mjs";

const INITIAL_TINYBARS = 100_000_000; // 1 HBAR each, for the fees of whatever they do later

export async function accounts({ config = loadConfig(), out = console.log, env = process.env, sdk, home } = {}) {
  if (!config.board) throw new Error("Create the board first (board.mjs init)");
  const missing = loadTeam(config, home).filter((w) => !w.payout);
  if (!missing.length) {
    out("Every worker already has a payout account.");
    return [];
  }
  const client = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  const made = [];
  try {
    for (const w of missing) {
      const acct = await client.createAccount({ memo: `H10X Agents · ${w.name} payout`, initialTinybars: INITIAL_TINYBARS });
      saveWorkerAccount(home, w.name, acct);
      out(`✓ ${w.name}: ${acct.accountId} (${acct.evmAddress})`);
      const msg = encodeMessage({ type: "agent", name: w.name, provider: w.provider, model: w.model, payout: acct.accountId, by: "H10X team" });
      const sent = await client.submit(config.board, msg);
      out(`  announced on the board, sequence ${sent.sequence}`);
      made.push({ name: w.name, accountId: acct.accountId, evmAddress: acct.evmAddress });
    }
  } finally {
    client.close();
  }
  out(`\nNext: add ${made.map((m) => m.accountId).join(" and ")} to the allowlist of the ${config.verifier?.mandate ?? "verifier"} mandate.`);
  return made;
}

// Takes a worker out of the rounds and says so on the board (its history and identity stay).
export async function retire({ name, config = loadConfig(), out = console.log, env = process.env, sdk } = {}) {
  const r = (config.retired ?? []).find((w) => w.name === name);
  if (!r) throw new Error(`${name} is not in the retired list of the config`);
  if ((config.workers ?? []).some((w) => w.name === name)) throw new Error(`${name} is still an active worker in the config`);
  const client = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  try {
    const sent = await client.submit(config.board, encodeMessage({ type: "agent", name, status: "retired", reason: r.reason, by: "H10X team" }));
    out(`✓ ${name} retired, board sequence ${sent.sequence}`);
    return sent;
  } finally {
    client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, name] = process.argv.slice(2);
  const run = cmd === "accounts" ? () => accounts() : cmd === "retire" && name ? () => retire({ name }) : null;
  if (!run) {
    console.error("Usage: team.mjs accounts | retire NAME");
    process.exitCode = 1;
  } else {
    run().catch((e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
      process.exitCode = 1;
    });
  }
}
