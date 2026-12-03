#!/usr/bin/env node
// The agent company: a worker that has earned its leash hires another agent. This creates the new agent's key in the
// local signer (only the public key comes out) and announces the hire on the board. The mandate itself is then
// created in the Agent Accounts console, owned by the worker's account through its agent wallet (wallet.mjs), which
// refuses anything above half of the worker's own earned leash.
//
//   hagente correr agents/tools/company.mjs hire Worker-Claude Scout-1

import { pathToFileURL } from "node:url";
import { buildState } from "../../docs/lib/reputation.js";
import { formatHbar, openAgentAccounts } from "../lib/agent-accounts.mjs";
import { companyCap } from "../lib/agent-wallet.mjs";
import { encodeMessage, readBoard } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { hederaClient } from "../lib/hedera.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret } from "../lib/secrets.mjs";
import { loadTeam } from "../lib/team.mjs";

const NAME = /^[A-Za-z][A-Za-z0-9-]{1,30}$/;

export async function hire({ manager, hireName, config = loadConfig(), out = console.log, env = process.env, open = openAgentAccounts, sdk, home, fetchImpl } = {}) {
  if (!NAME.test(hireName ?? "")) throw new Error("The new agent needs a short name (letters, digits, dashes)");
  const boss = loadTeam(config, home).find((w) => w.name === manager);
  if (!boss?.payout) throw new Error(`${manager} is not a worker with a payout account`);
  const { agents } = buildState(await readBoard(config.mirror, config.board, { fetchImpl }), { boardAccount: config.operator });
  const scores = (agents.find((a) => a.name === manager)?.rounds ?? []).map((r) => r.score);
  const cap = companyCap(scores);
  if (cap.level === "Probation") throw new Error(`${manager} is on Probation: it has not earned the right to hire yet`);

  const aa = await open();
  let did;
  try {
    const created = await aa.createAgentKey(hireName);
    did = created?.did ?? (typeof created === "string" ? created : null);
    if (!/^0x0[23][0-9a-fA-F]{64}$/.test(did ?? "")) throw new Error(`The signer did not return a public key: ${preview(created, 200)}`);
  } finally {
    await aa.close();
  }
  out(`✓ ${hireName}: new agent key ${did}`);
  out(`  ${manager} (${cap.level}) may give it at most ${formatHbar(cap.maxPerTx)} per payment and ${formatHbar(cap.dailyCap)} a day`);

  const board = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  try {
    const r = await board.submit(
      config.board,
      encodeMessage({ type: "company", manager, action: "hire", agent: hireName, agentPubKey: did, cap: { maxPerTx: cap.maxPerTx.toString(), dailyCap: cap.dailyCap.toString() } }),
    );
    out(`  announced on the board, sequence ${r.sequence}`);
  } finally {
    board.close();
  }
  out(`\nNext: in the Agent Accounts console, connect the wallet of ${manager} (hagente correr agents/tools/wallet.mjs ${manager})`);
  out(`and create a mandate for this agent key, inside those limits.`);
  return { did, cap };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, manager, hireName] = process.argv.slice(2);
  if (cmd !== "hire") {
    console.error("Usage: company.mjs hire MANAGER NEW-AGENT-NAME");
    process.exitCode = 1;
  } else {
    hire({ manager, hireName }).catch((e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
      process.exitCode = 1;
    });
  }
}
