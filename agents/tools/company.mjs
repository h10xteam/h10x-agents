#!/usr/bin/env node
// The agent company: a worker that has earned its leash hires another agent. This creates the new agent's key in the
// local signer (only the public key comes out) and announces the hire on the board. The mandate itself is then
// created in the Agent Accounts console, owned by the worker's account through its agent wallet (wallet.mjs), which
// refuses anything above half of the worker's own earned leash.
//
//   hagente correr agents/tools/company.mjs hire Worker-Claude Scout-1
//
// The manager's budget closes by itself unless re-earned (round.mjs keeps its expiry). To see it close for real,
// a short expiry that runs before the next round, and a check of what the network did:
//
//   hagente correr agents/tools/company.mjs expiry-test Worker-Claude 10
//   hagente correr agents/tools/company.mjs expiry-check 0.0.SCHEDULE

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { buildState } from "../../docs/lib/reputation.js";
import { formatHbar, openAgentAccounts } from "../lib/agent-accounts.mjs";
import { DIAMOND_ID, companyCap, lastExpiry } from "../lib/agent-wallet.mjs";
import { encodeMessage, readBoard } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { hbarAllowance, hederaClient, scheduleState } from "../lib/hedera.mjs";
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

const utc = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const secOf = (ts) => Number(String(ts ?? "").split(".")[0]) * 1000;

// A short, real expiry of the manager's budget: the network sets it to 0 in a few minutes. It must run before the next
// round (at :14), or that round would move it forward; the round after it closes refills it only if the manager passes.
export async function expiryTest({ manager, minutes, config = loadConfig(), out = console.log, env = process.env, sdk, home, fetchImpl = globalThis.fetch, now = Date.now, readKey = (f) => fs.readFileSync(f, "utf8").trim() } = {}) {
  const m = Number(minutes);
  if (!Number.isInteger(m) || m < 3 || m > 40) throw new Error("MINUTES: a whole number from 3 to 40");
  const bud = config.company?.budget;
  if (!bud || bud.manager !== manager) throw new Error(`${manager} has no budget in the config`);
  const w = loadTeam(config, home).find((x) => x.name === manager);
  if (!w?.payout || !w.keyFile) throw new Error(`${manager}: no account or key in the box`);
  const t = now();
  const expiresSec = Math.floor(t / 1000) + m * 60;
  const next = new Date(t);
  next.setUTCMinutes(14, 0, 0);
  if (next.getTime() <= t) next.setUTCHours(next.getUTCHours() + 1);
  if (expiresSec * 1000 > next.getTime() - 4 * 60_000) throw new Error(`It would close at ${utc(expiresSec * 1000)}, too close to the next round (${utc(next.getTime())}), which would move it forward. Use fewer minutes or run it after that round.`);
  const left = await hbarAllowance(config.mirror, w.payout, DIAMOND_ID, fetchImpl);
  out(`${manager}'s budget for ${bud.for ?? "its hires"} at Agent Accounts: ${formatHbar(left)} now`);
  const { agents } = buildState(await readBoard(config.mirror, config.board, { fetchImpl }), { boardAccount: config.operator });
  const prev = lastExpiry(agents.find((a) => a.name === manager)?.company ?? []);
  const live = prev && prev.expiresAt > t ? prev : null;
  const board = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  try {
    const s = await board.scheduleAllowanceExpiry({ owner: w.payout, ownerKeyDer: readKey(w.keyFile), spender: DIAMOND_ID, expiresAt: expiresSec * 1000, memo: `H10X: short test of ${manager}'s budget expiry` });
    out(`✓ schedule ${s.scheduleId}: the network sets it to 0 at ${utc(expiresSec * 1000)} (in ${m} min) · ${s.status}`);
    out(`  signatures on it: ${manager} ${s.signed?.manager ? "✓" : "✗"} · board (payer) ${s.signed?.board ? "✓" : "✗"}${s.signed?.error ? ` · ${preview(s.signed.error, 120)}` : ""}`);
    // the expiry the rounds keep is replaced by this one, so no older one is left behind
    let replaced = null;
    if (live) {
      try {
        replaced = { scheduleId: live.scheduleId, deleted: (await board.deleteSchedule(live.scheduleId)).status };
        out(`  the rounds' expiry ${live.scheduleId} deleted (${replaced.deleted}): this one replaces it`);
      } catch (e) {
        replaced = { scheduleId: live.scheduleId, deleted: null };
        out(`  ✗ the rounds' expiry ${live.scheduleId} not deleted (${preview(e?.message ?? String(e), 120)}): it still closes the budget at its time`);
      }
    }
    const r = await board.submit(
      config.board,
      encodeMessage({
        type: "company", manager, action: "expiry", verdict: "test", agent: bud.for ?? null, scheduleId: s.scheduleId, expiresAt: String(expiresSec), minutes: m, txId: s.txId,
        ...(replaced ? { replaces: replaced.scheduleId, deleted: replaced.deleted } : {}),
        ...(s.status === "SUCCESS" ? { confirmed: { by: "consensus node receipt", status: s.status } } : {}),
      }),
    );
    out(`  announced on the board, sequence ${r.sequence}`);
    out(`  https://hashscan.io/testnet/schedule/${s.scheduleId}`);
    out(`\nAfter ${utc(expiresSec * 1000)}: hagente correr agents/tools/company.mjs expiry-check ${s.scheduleId}`);
    return s;
  } finally {
    board.close();
  }
}

// What the network did with an expiry, and the manager's budget now (mirror node only, no keys).
export async function expiryCheck({ scheduleId, config = loadConfig(), out = console.log, home, fetchImpl = globalThis.fetch } = {}) {
  if (!/^0\.0\.\d+$/.test(scheduleId ?? "")) throw new Error("A schedule id like 0.0.123");
  const st = await scheduleState(config.mirror, scheduleId, fetchImpl);
  const state = st.executedAt ? `run by the network at ${utc(secOf(st.executedAt))}` : st.deleted ? "deleted (replaced by a newer one)" : "not run yet";
  out(`schedule ${scheduleId}: due ${st.expiresAt ? utc(secOf(st.expiresAt)) : "?"} · ${state} · ${st.signatures} signature(s)${st.waitForExpiry ? " · waits for its time" : ""}`);
  const bud = config.company?.budget;
  const w = bud ? loadTeam(config, home).find((x) => x.name === bud.manager) : null;
  if (w?.payout) out(`${bud.manager}'s budget for ${bud.for ?? "its hires"} at Agent Accounts: ${formatHbar(await hbarAllowance(config.mirror, w.payout, DIAMOND_ID, fetchImpl))} now`);
  return st;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, a, b] = process.argv.slice(2);
  const run = cmd === "hire" ? () => hire({ manager: a, hireName: b })
    : cmd === "expiry-test" ? () => expiryTest({ manager: a, minutes: b })
    : cmd === "expiry-check" ? () => expiryCheck({ scheduleId: a })
    : null;
  if (!run) {
    console.error("Usage: company.mjs hire MANAGER NEW-AGENT-NAME | expiry-test MANAGER MINUTES | expiry-check SCHEDULE-ID");
    process.exitCode = 1;
  } else {
    run().catch((e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
      process.exitCode = 1;
    });
  }
}
