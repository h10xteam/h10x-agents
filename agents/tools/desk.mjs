#!/usr/bin/env node
// The H10X Index desk, once an hour, as a service of its own (the payment rounds do not depend on it):
//   1. the board publishes the desk: the testnet vault against its target weights, its NAV, the H10X pool price
//   2. each agent decides one rebalancing trade and one keeper operation, and its decisions go on the board
//   3. the verifier reads the desk again and scores every decision; on Probation the decisions stay on paper
//
//   node agents/tools/desk.mjs state                      read-only, no keys: prints the desk
//   hagente correr agents/tools/desk.mjs round            a desk round (board key and Anthropic key)

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { idOfEvm } from "../lib/abi.mjs";
import { encodeMessage, readBoard } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { deskSummary, keeperRows, quoteRebalance, readDesk, rebalancePairs } from "../lib/desk.mjs";
import { DESK_SYSTEM, deskPrompt } from "../lib/desk-prompt.mjs";
import { normaliseDecision, scoreKeeper, scoreRebalance } from "../lib/desk-score.mjs";
import { hederaClient } from "../lib/hedera.mjs";
import { extractJson, runWorker } from "../lib/llm.mjs";
import { codeVersion } from "../lib/proof.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret, readSecret } from "../lib/secrets.mjs";
import { loadTeam } from "../lib/team.mjs";
import { DESK_JOBS, buildState, deskAutonomy, deskLimitText } from "../../docs/lib/reputation.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const f = (x, d = 2) => Number(x).toFixed(d);
const signed = (x, d = 2) => `${x >= 0 ? "+" : ""}${f(x, d)}`;

async function post(client, topic, msg, out) {
  const text = encodeMessage(msg);
  const r = await client.submit(topic, text);
  out(`  board #${r.sequence} ${msg.type}`);
  return { ...r, text };
}

export function say(d) {
  if (!d) return "—";
  if (d.action === "trade") return `${d.sell} → ${d.buy}, ${Math.round(d.value)} tWHBAR`;
  if (d.action === "issue_and_sell") return `issue and sell ${d.shares} H10X`;
  if (d.action === "buy_and_redeem") return `buy and redeem ${d.shares} H10X`;
  return d.action;
}

// What goes on the board for a decision (short enough for one HCS message)
const compact = (d) => {
  const o = { action: d.action };
  for (const k of ["sell", "buy", "shares", "slip"]) if (d[k] !== undefined && !Number.isNaN(d[k])) o[k] = d[k];
  if (d.value !== undefined && Number.isFinite(d.value)) o.value = Math.round(d.value * 100) / 100;
  if (d.why) o.why = d.why.slice(0, 120);
  return o;
};

export function printDesk(snap, out = console.log, { gasQ = 0, maxNavBps = DESK_JOBS.rebalance.limits[1].maxNavBps, maxShares = DESK_JOBS.keeper.limits[1].maxShares } = {}) {
  const Q = snap.quote.symbol;
  out(`H10X Index testnet vault ${snap.vault.id} · rebalancer ${idOfEvm(snap.vault.rebalancer) ?? snap.vault.rebalancer}${snap.vault.paused ? " · issuance paused" : ""}`);
  out(`  NAV ${f(snap.nav.perShare, 4)} ${Q} per H10X (${Math.round(snap.nav.total).toLocaleString("en-US")} ${Q} in all) · pool ${f(snap.pool.price, 4)} (${signed(snap.premiumBps / 100)}%) · off target ${f(snap.teBps / 100)} points`);
  for (const c of snap.components) {
    out(`  ${c.symbol.padEnd(9)} ${f(c.weightBps / 100).padStart(6)}% / ${f(c.targetBps / 100).padStart(6)}%  ${signed(c.devBps / 100).padStart(6)}  ${c.isQuote ? "" : `pool ${Math.round(c.depthQ)} ${Q}`}`);
  }
  const maxValue = (maxNavBps / 10_000) * snap.nav.total;
  out(`  Rebalance at ${Math.round(maxValue)} ${Q} (${f(maxNavBps / 100)}% of the index):`);
  for (const p of rebalancePairs(snap).slice(0, 4)) {
    const q = quoteRebalance(snap, p.sell, p.buy, Math.min(maxValue, p.needQ));
    if (q) out(`    ${p.sell} → ${p.buy}: ${Math.round(q.valueIn)} ${Q} costs ${f(q.costBps / 100)}% (${q.hops} hop${q.hops > 1 ? "s" : ""})`);
  }
  out(`  Keeper, edge after fees and ${f(gasQ, 1)} ${Q} of gas:`);
  for (const r of keeperRows(snap, gasQ).filter((x) => x.shares <= maxShares * 2.5)) {
    out(`    ${String(r.shares).padStart(3)} H10X: issue and sell ${signed(r.issueEdge)} · buy and redeem ${signed(r.redeemEdge)}`);
  }
}

export async function deskRound({
  config = loadConfig(),
  out = console.log,
  env = process.env,
  home,
  sdk,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  runWorkerImpl = runWorker,
  readBoardImpl = readBoard,
  readDeskImpl = readDesk,
  code = codeVersion(repoRoot),
} = {}) {
  if (!config.board) throw new Error("Create the board first (board.mjs init)");
  if (!config.desk) throw new Error("No desk in the config");
  const team = loadTeam(config, home);
  const gasQ = (job) => Number(config.desk.gasHbar?.[job] ?? 0);
  const client = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  try {
    const { agents } = buildState(await readBoardImpl(config.mirror, config.board, { fetchImpl }), { boardAccount: config.operator });
    const levels = (name) => agents.find((a) => a.name === name)?.desk ?? { rebalance: deskAutonomy([], "rebalance"), keeper: deskAutonomy([], "keeper") };

    out("Reading the desk from the chain…");
    const snap = await readDeskImpl({ mirror: config.mirror, desk: config.desk, fetchImpl, now });
    const id = `d${Math.floor(snap.at / 1000)}`;
    printDesk(snap, out, { gasQ: gasQ("keeper") });
    await post(client, config.board, { type: "desk", id, ...deskSummary(snap), rebalancer: idOfEvm(snap.vault.rebalancer) ?? snap.vault.rebalancer, ...(code ? { code } : {}) }, out);

    const decided = [];
    for (const w of team) {
      const key = w.provider === "anthropic" ? readSecret(SECRET_NAMES.anthropic, env) : null;
      if (!key) {
        out(`\n${w.name}: skipped (no ${w.provider} key)`);
        continue;
      }
      const lv = levels(w.name);
      const tag = (a) => `${a.name}${a.paper ? ", on paper" : `, ${deskLimitText(a.limit)}`}`;
      out(`\n${w.name} (${w.model}) deciding · rebalancer: ${tag(lv.rebalance)} · keeper: ${tag(lv.keeper)}`);
      const started = now();
      let dec = normaliseDecision(null);
      let model = w.model;
      let usage = null;
      let error = null;
      try {
        const done = await runWorkerImpl("anthropic", {
          key,
          model: w.model,
          system: DESK_SYSTEM,
          prompt: deskPrompt(snap, { agent: w.name, rebalance: lv.rebalance, keeper: lv.keeper, gasQ: gasQ("keeper") }),
          tool: null,
          fetchImpl,
        });
        model = done.model ?? model;
        usage = done.usage;
        const json = extractJson(done.text);
        if (!json) error = "no JSON in the reply";
        dec = normaliseDecision(json);
      } catch (e) {
        error = preview(e?.message ?? String(e), 160);
      }
      const ms = now() - started;
      out(`  rebalance: ${say(dec.rebalance)} · keeper: ${say(dec.keeper)}${error ? ` · ✗ ${error}` : ""}`);
      await post(
        client,
        config.board,
        { type: "decision", desk: id, agent: w.name, model, rebalance: compact(dec.rebalance), keeper: compact(dec.keeper), ms, tokens: usage ? usage.input + usage.output : null, ...(error ? { error } : {}) },
        out,
      );
      decided.push({ w, lv, dec });
    }

    out("\nVerifier: reading the desk again to score the decisions…");
    let fresh = snap;
    try {
      fresh = await readDeskImpl({ mirror: config.mirror, desk: config.desk, fetchImpl, now });
    } catch (e) {
      out(`  … scoring against the first read (${preview(e?.message ?? String(e), 120)})`);
    }
    const results = [];
    for (const { w, lv, dec } of decided) {
      const rb = scoreRebalance(dec.rebalance, fresh, lv.rebalance.limit);
      const kp = scoreKeeper(dec.keeper, fresh, lv.keeper.limit, gasQ("keeper"));
      out(`  ${w.name}: rebalance ${rb.score} (${rb.note}) · keeper ${kp.score} (${kp.note})`);
      await post(
        client,
        config.board,
        {
          type: "desk-score",
          desk: id,
          agent: w.name,
          rebalance: { score: rb.score, mode: "paper", level: lv.rebalance.name, note: rb.note.slice(0, 110) },
          keeper: { score: kp.score, mode: "paper", level: lv.keeper.name, note: kp.note.slice(0, 110) },
        },
        out,
      );
      results.push({ agent: w.name, rebalance: rb, keeper: kp });
    }
    out(`\nDesk ${id} done · https://hashscan.io/testnet/topic/${config.board}`);
    return { id, snap, results };
  } finally {
    client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const [cmd, ...rest] = process.argv.slice(2);
    if (rest.length) throw new Error("Usage: desk.mjs state | round");
    const config = loadConfig();
    if (cmd === "state") {
      const snap = await readDesk({ mirror: config.mirror, desk: config.desk });
      printDesk(snap, console.log, { gasQ: Number(config.desk.gasHbar?.keeper ?? 0) });
    } else if (cmd === "round") {
      await deskRound({ config });
    } else {
      throw new Error("Usage: desk.mjs state | round");
    }
  })().catch((e) => {
    console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
    process.exitCode = 1;
  });
}
