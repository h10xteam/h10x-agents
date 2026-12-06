#!/usr/bin/env node
// The H10X Index desk, once an hour, as a service of its own (the payment rounds do not depend on it):
//   1. the board publishes the desk: the testnet vault against its target weights, its NAV, the H10X pool price
//   2. each agent decides one rebalancing trade and one keeper operation, and its decisions go on the board
//   3. the verifier reads the desk again and scores every decision
//   x402: before deciding, each agent buys the desk brief from the desk over x402, paying from its own account; the
//      payment is verified and settled by an x402 facilitator and checked against a consensus node's record.
//   4. real trades, only where earned: the agent must be Trusted or Proven in that job, hold the job on-chain (the
//      vault's rebalancer, or the keeper with its own inventory), and its decision must score at least 0.6. The trade
//      is checked before signing, confirmed with a consensus node's record and measured afterwards (distance to target
//      or premium, and what it got against the quote); the result goes on the board and to ERC-8004.
//
//   node agents/tools/desk.mjs state                        read-only, no keys: the desk
//   node agents/tools/desk.mjs inventory                    read-only: what the keeper holds and has approved
//   hagente correr agents/tools/desk.mjs round              a desk round
//   hagente correr agents/tools/desk.mjs setup-keeper [--redeem N]
//                                                           once: associate the basket, approve the vault and the V2
//                                                           router; with --redeem, turn N H10X into components

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evmOf, idOfEvm, sameAddress } from "../lib/abi.mjs";
import { encodeMessage, readBoard } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { deskSummary, keeperRows, mirrorCaller, quoteRebalance, readDesk, rebalancePairs } from "../lib/desk.mjs";
import { DESK_SYSTEM, deskPrompt } from "../lib/desk-prompt.mjs";
import { normaliseDecision, scoreKeeper, scoreRebalance } from "../lib/desk-score.mjs";
import { TSEL, checkCall, encodeRedeem, firstWord, hbarOf, inventoryOf, planKeeper, planRebalance, quoteRedeem, sendCall, setupKeeper } from "../lib/desk-trade.mjs";
import { arrayAt, big, words } from "../lib/abi.mjs";
import { REPUTATION_REGISTRY, contractIdOf, giveFeedback } from "../lib/erc8004.mjs";
import { hederaClient, loadSdk } from "../lib/hedera.mjs";
import { extractJson, runWorker } from "../lib/llm.mjs";
import { codeVersion } from "../lib/proof.mjs";
import { NETWORK as X402_NETWORK, facilitatorClient, feePayerFrom, payAndFetch, requirementsFor, startServer } from "../lib/x402.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret, readSecret } from "../lib/secrets.mjs";
import { loadTeam } from "../lib/team.mjs";
import { DESK_JOBS, buildState, deskAutonomy, deskLimitText } from "../../docs/lib/reputation.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const f = (x, d = 2) => Number(x).toFixed(d);
const signed = (x, d = 2) => `${x >= 0 ? "+" : ""}${f(x, d)}`;
const r2 = (x) => Math.round(x * 100) / 100;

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
  out(`  Rebalance at ${Math.floor(maxValue)} ${Q} (${f(maxNavBps / 100)}% of the index):`);
  for (const p of rebalancePairs(snap).slice(0, 4)) {
    const q = quoteRebalance(snap, p.sell, p.buy, Math.min(maxValue, p.needQ));
    if (q) out(`    ${p.sell} → ${p.buy}: ${Math.round(q.valueIn)} ${Q} costs ${f(q.costBps / 100)}% (${q.hops} hop${q.hops > 1 ? "s" : ""})`);
  }
  out(`  Keeper, edge after fees and ${f(gasQ, 1)} ${Q} of gas:`);
  for (const r of keeperRows(snap, gasQ).filter((x) => x.shares <= maxShares * 2.5)) {
    out(`    ${String(r.shares).padStart(3)} H10X: issue and sell ${signed(r.issueEdge)} · buy and redeem ${signed(r.redeemEdge)}`);
  }
}

// Token allowances the keeper has given, from the mirror node: "token>spender" → amount
export async function allowancesOf(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}/allowances/tokens?limit=100`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} reading ${accountId}'s allowances`);
  const body = await res.json();
  return Object.fromEntries((body.allowances ?? []).map((a) => [`${a.token_id}>${a.spender}`, String(a.amount ?? a.amount_granted ?? 0)]));
}

// Is the keeper ready: every component and H10X approved to the vault, the quote token and H10X to the V2 router.
export function keeperReady(snap, allowances) {
  const vault = snap.vault.id;
  const router = idOfEvm(snap.vault.routerV2);
  const need = [...snap.components.map((c) => `${c.id}>${vault}`), `${snap.h10x.id}>${vault}`, `${snap.quote.id}>${router}`, `${snap.h10x.id}>${router}`];
  const missing = need.filter((k) => !(BigInt(allowances[k] ?? 0) > 0n));
  return { ok: missing.length === 0, missing };
}

const dayOf = (ts) => new Date(Number(String(ts ?? "0").split(".")[0]) * 1000).toISOString().slice(0, 10);

// Value of token amounts (raw, in basket order) at the desk's mid prices, in the quote token
const basketValue = (snap, amounts) => snap.components.reduce((s, c, i) => s + (Number(amounts[i] ?? 0n) * c.priceRaw) / 10 ** snap.quote.decimals, 0);

// Waits until the mirror node has the record of this contract call (then a little more), so that what is read next
// already includes it. Gives up quietly after about 20 seconds.
export async function waitForMirror({ mirror, txId, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 12, delayMs = 1_500 }) {
  const m = /^(0\.0\.\d+)@(\d+)\.(\d+)$/.exec(txId ?? "");
  if (!m) return false;
  const url = `${mirror}/api/v1/contracts/results/${m[1]}-${m[2]}-${m[3]}`;
  for (let i = 0; i < tries; i++) {
    try {
      if ((await fetchImpl(url)).ok) {
        await sleep(delayMs);
        return true;
      }
    } catch {
      // not there yet
    }
    await sleep(delayMs);
  }
  return false;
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
  callImpl,
  sendCallImpl = sendCall,
  feedbackImpl = giveFeedback,
  readKey = (file) => fs.readFileSync(file, "utf8").trim(),
  code = codeVersion(repoRoot),
  waitMirrorImpl = waitForMirror,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  resourceFetch = globalThis.fetch,
} = {}) {
  if (!config.board) throw new Error("Create the board first (board.mjs init)");
  if (!config.desk) throw new Error("No desk in the config");
  const desk = config.desk;
  const team = loadTeam(config, home);
  const gasQ = (job) => Number(desk.gasHbar?.[job] ?? 0);
  const call = callImpl ?? mirrorCaller(config.mirror, fetchImpl);
  const readSnap = () => readDeskImpl({ mirror: config.mirror, desk, fetchImpl, now, call });
  const client = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  let shop = null;
  try {
    const { agents, desks } = buildState(await readBoardImpl(config.mirror, config.board, { fetchImpl }), { boardAccount: config.operator });
    const levels = (name) => agents.find((a) => a.name === name)?.desk ?? { rebalance: deskAutonomy([], "rebalance"), keeper: deskAutonomy([], "keeper") };
    const today = new Date(now()).toISOString().slice(0, 10);
    const tradesToday = (name, job) => desks.filter((d) => dayOf(d.at) === today).flatMap((d) => d.agents[name]?.trades ?? []).filter((t) => t.job === job).length;

    out("Reading the desk from the chain…");
    const snap = await readSnap();
    const id = `d${Math.floor(snap.at / 1000)}`;
    printDesk(snap, out, { gasQ: gasQ("keeper") });
    await post(client, config.board, { type: "desk", id, ...deskSummary(snap), rebalancer: idOfEvm(snap.vault.rebalancer) ?? snap.vault.rebalancer, ...(code ? { code } : {}) }, out);

    // x402: the desk sells this hour's brief to each agent; the agent pays from its own account.
    const x = desk.x402?.enabled ? desk.x402 : null;
    const briefs = new Map();
    const sold = new Map();
    let price = 0n;
    if (x) {
      try {
        const facilitator = facilitatorClient({ url: x.facilitator, fetchImpl });
        const feePayer = feePayerFrom(await facilitator.supported(), x.network ?? X402_NETWORK);
        if (!feePayer) throw new Error(`${facilitator.url} sponsors no fee payer on ${x.network ?? X402_NETWORK}`);
        price = BigInt(x.priceTinybars ?? 1_000_000);
        const agentOf = (url) => url.searchParams.get("agent");
        shop = await startServer({
          port: x.port ?? 0,
          facilitator,
          confirm: (txId) => client.paymentRecord(txId),
          routes: {
            "/desk/brief": {
              description: "H10X desk brief: the index vault, its pools and this hour's quotes, read on-chain",
              requirements: (url) => (briefs.has(agentOf(url)) ? requirementsFor({ payTo: x.payTo, amount: price, feePayer, network: x.network ?? X402_NETWORK }) : null),
              payer: (url) => team.find((w) => w.name === agentOf(url))?.payout ?? null,
              serve: (url) => ({ desk: id, agent: agentOf(url), brief: briefs.get(agentOf(url)) }),
            },
          },
          onPaid: ({ url, result }) => sold.set(agentOf(url), result),
        });
        out(`x402: the desk sells its brief for ${f(Number(price) / 1e8, 2)} HBAR, settled by ${facilitator.url} (fee payer ${feePayer})`);
      } catch (e) {
        out(`x402: off this round (${preview(e?.message ?? String(e), 160)})`);
        shop = null;
      }
    }

    // One agent buys its brief: its own checks, its own signature, then the board records the purchase.
    const buyBrief = async (w) => {
      if (!w.keyFile || !w.payout) return { ok: false, error: "no key or account for this agent" };
      const r = await payAndFetch(`${shop.url}/desk/brief?agent=${encodeURIComponent(w.name)}`, {
        sdk: client.sdk,
        payer: w.payout,
        keyDer: readKey(w.keyFile),
        maxTinybars: BigInt(x.maxTinybars ?? price),
        expectPayTo: x.payTo,
        fetchImpl: resourceFetch,
      });
      const seller = sold.get(w.name);
      let brief = null;
      try {
        brief = r.ok ? JSON.parse(r.body).brief : null;
      } catch {
        brief = null;
      }
      const error = r.refused ? `refused to pay: ${r.refused.join("; ")}` : (r.error ?? seller?.error ?? (r.ok && !brief ? "empty brief" : null));
      const msg = {
        type: "purchase", desk: id, agent: w.name, what: "desk brief", via: "x402", tinybars: price.toString(), payTo: x.payTo,
        txId: r.paid?.txId ?? seller?.txId ?? null, facilitator: new URL(x.facilitator).host,
        ...(seller?.confirmed ? { confirmed: seller.confirmed } : {}), ...(error ? { error: preview(error, 140) } : {}),
      };
      out(`  x402: ${brief && !error ? `✓ paid ${f(Number(price) / 1e8, 2)} HBAR for the brief · ${msg.txId}` : `✗ ${error}`}`);
      await post(client, config.board, msg, out);
      return { ok: !!brief && !error, brief };
    };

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
      let prompt = deskPrompt(snap, { agent: w.name, rebalance: lv.rebalance, keeper: lv.keeper, gasQ: gasQ("keeper") });
      let paidBrief = false;
      if (shop) {
        briefs.set(w.name, prompt);
        try {
          const bought = await buyBrief(w);
          paidBrief = bought.ok;
          if (bought.ok) prompt = bought.brief; // it decides on what it paid for
        } catch (e) {
          out(`  x402: ✗ ${preview(e?.message ?? String(e), 140)}`);
        }
      }
      const started = now();
      let dec = normaliseDecision(null);
      let model = w.model;
      let usage = null;
      let error = null;
      let stop = null;
      let retried = false;
      try {
        const ask = (p) => runWorkerImpl("anthropic", { key, model: w.model, system: DESK_SYSTEM, prompt: p, tool: null, fetchImpl });
        const add = (u) => (u ? { input: (usage?.input ?? 0) + (u.input ?? 0), output: (usage?.output ?? 0) + (u.output ?? 0) } : usage);
        let done = await ask(prompt);
        model = done.model ?? model;
        usage = add(done.usage);
        stop = done.stopReason ?? null;
        let json = extractJson(done.text, { want: ["rebalance", "keeper"] });
        if (!json) {
          // One more chance, as a careful desk would ask: the same brief, and only the JSON this time.
          out(`  ✗ its reply could not be read${stop ? ` (stop: ${stop})` : ""}: ${preview(String(done.text ?? "").replace(/\s+/g, " "), 200)}`);
          retried = stop ?? true; // on the board: why it was asked again (e.g. "max_tokens")
          done = await ask(`${prompt}\n\nYour previous reply could not be read: it had no complete JSON object. Reply now with only the JSON object, with no explanation before or after it.`);
          usage = add(done.usage);
          stop = done.stopReason ?? stop;
          json = extractJson(done.text, { want: ["rebalance", "keeper"] });
        }
        if (!json) error = "no JSON in the reply";
        dec = normaliseDecision(json);
      } catch (e) {
        error = preview(e?.message ?? String(e), 160);
      }
      const ms = now() - started;
      out(`  rebalance: ${say(dec.rebalance)} · keeper: ${say(dec.keeper)}${retried ? " · after one retry" : ""}${error ? ` · ✗ ${error}` : ""}`);
      await post(
        client,
        config.board,
        {
          type: "decision", desk: id, agent: w.name, model, rebalance: compact(dec.rebalance), keeper: compact(dec.keeper), ms,
          tokens: usage ? usage.input + usage.output : null, ...(usage ? { outTokens: usage.output } : {}),
          ...(stop && stop !== "end_turn" ? { stop } : {}), ...(retried ? { retried } : {}), ...(error ? { error } : {}),
        },
        out,
      );
      decided.push({ w, lv, dec, paidBrief });
    }

    out("\nVerifier: reading the desk again to score the decisions…");
    let fresh = snap;
    try {
      fresh = await readSnap();
    } catch (e) {
      out(`  … scoring against the first read (${preview(e?.message ?? String(e), 120)})`);
    }

    const minScore = Number(desk.minScoreToTrade ?? 0.6);
    const caps = desk.dailyTrades ?? { rebalance: 6, keeper: 8 };
    const minGas = desk.minGasHbar ?? { rebalance: 5, keeper: 3 };
    const nowS = () => Math.floor(now() / 1000);
    let reputationContract = null;

    // A real trade, when every condition holds; otherwise the decision stays on paper and says why.
    const realTrade = async ({ w, lv, job, dec, scored, paidBrief }) => {
      const executor = job === "rebalance" ? desk.rebalancer : desk.keeper;
      const level = lv[job];
      const paper = (note) => ({ mode: "paper", score: scored.score, note: scored.note, paperWhy: note });
      if (desk.trade !== true) return paper("trading is off in the config");
      if (w.name !== executor) return paper(`${executor} holds this job`);
      if (level.paper) return paper("on Probation");
      if (shop && x?.requiredForTrades !== false && !paidBrief) return paper("no paid brief this hour");
      const trades = dec.action === "trade" || dec.action === "issue_and_sell" || dec.action === "buy_and_redeem";
      if (!trades) return { mode: "real", score: scored.score, note: scored.note };
      if (scored.score < minScore) return { mode: "real", score: scored.score, note: `${scored.note}; not traded: below ${minScore}` };
      if (tradesToday(w.name, job) >= (caps[job] ?? 0)) return paper(`daily limit of ${caps[job]} trades reached`);
      if (!w.keyFile || !w.payout || !w.evmAddress) return paper("no key or account for this agent");
      const gasLeft = await hbarOf(config.mirror, w.payout, fetchImpl);
      if (gasLeft < (minGas[job] ?? 0)) return paper(`only ${gasLeft.toFixed(2)} HBAR left for gas`);

      let plan;
      if (job === "rebalance") {
        plan = await planRebalance({ call, snap: fresh, dec, limit: level.limit, agentEvm: w.evmAddress, nowS: nowS() });
      } else {
        const ready = keeperReady(fresh, await allowancesOf(config.mirror, w.payout, fetchImpl));
        if (!ready.ok) return paper("keeper not set up (desk.mjs setup-keeper)");
        const inventory = await inventoryOf(config.mirror, w.payout, fetchImpl);
        plan = await planKeeper({ call, snap: fresh, dec, limit: level.limit, agentEvm: w.evmAddress, inventory, quoter: evmOf(desk.quoterV2), routerV2: idOfEvm(fresh.vault.routerV2), poolFee: desk.poolFee, nowS: nowS() });
      }
      if (!plan.ok) return paper(plan.problems.join("; "));
      const p = plan.plan;
      const steps = p.steps ?? [{ what: "rebalance", contract: p.contract, gas: p.gas, data: p.data }];
      const allowed = [
        { contract: fresh.vault.id, selectors: job === "rebalance" ? [TSEL.rebalanceV1] : [TSEL.issue, TSEL.redeem] },
        ...(job === "keeper" ? [{ contract: idOfEvm(fresh.vault.routerV2), selectors: [TSEL.exactInput] }] : []),
      ];
      const keyDer = readKey(w.keyFile);
      const sent = [];
      for (const step of steps) {
        const chk = checkCall(step, { allowed });
        if (!chk.ok) return { mode: "real", score: 0, note: `refused before signing: ${chk.problem}`, sent };
        out(`  ${w.name} signs ${step.what} (${step.contract})…`);
        const r = await sendCallImpl({ sdk: client.sdk, accountId: w.payout, keyDer, step });
        sent.push({ what: step.what, ...r });
        out(`    ${r.ok ? "✓" : "✗"} ${r.status}${r.error ? ` (${preview(r.error, 120)})` : ""} · ${r.txId}`);
        if (!r.ok) break;
      }
      const ok = sent.length === steps.length && sent.every((s) => s.ok);
      const gasHbar = sent.reduce((s, x) => s + Number(x.feeTinybars ?? 0), 0) / 1e8;
      // Measure only once the mirror node has the trade: read too soon, it still shows the state before it.
      await waitMirrorImpl({ mirror: config.mirror, txId: sent.at(-1)?.txId, fetchImpl, sleep });
      let after = null;
      for (let i = 0; i < 4; i++) {
        try {
          after = await readSnap();
        } catch {
          after = null; // measured as far as the records allow
        }
        const unchanged = after && (job === "rebalance" ? after.teBps === fresh.teBps : after.premiumBps === fresh.premiumBps);
        if (!ok || !unchanged) break;
        await sleep(2_000);
      }
      if (!ok) return { mode: "real", score: 0, note: `the ${sent.at(-1)?.what ?? "trade"} failed: ${sent.at(-1)?.status ?? "not sent"}`, sent, gasHbar, after };
      if (job === "rebalance") {
        const got = firstWord(sent[0].returned);
        const better = after ? after.teBps < fresh.teBps : true;
        const score = r2(scored.score * (better ? 1 : 0.5));
        return {
          mode: "real", score, sent, gasHbar, after,
          note: `${scored.note}; off target ${f(fresh.teBps / 100)} → ${after ? f(after.teBps / 100) : "?"} points`,
          trade: { action: "trade", sell: p.sell, buy: p.buy, in: p.amountIn.toString(), out: got?.toString() ?? null, quoted: p.quoted.toString(), before: { teBps: Math.round(fresh.teBps) }, after: after ? { teBps: Math.round(after.teBps) } : null },
        };
      }
      const Qd = 10 ** fresh.quote.decimals;
      let edge;
      let got;
      if (p.action === "issue_and_sell") {
        const proceeds = Number(firstWord(sent[1].returned) ?? 0n) / Qd;
        edge = proceeds - basketValue(fresh, p.amountsIn) - gasHbar;
        got = { issued: p.sharesOut.toString(), sold: proceeds };
      } else {
        const outs = arrayAt(sent[1].returned, big(words(sent[1].returned)[0] ?? "0"));
        edge = basketValue(fresh, outs) - Number(p.spend) / Qd - gasHbar;
        got = { bought: p.redeemShares.toString(), redeemedValue: r2(basketValue(fresh, outs)) };
      }
      const score = r2(scored.score * (edge >= 0 ? 1 : 0.5));
      return {
        mode: "real", score, sent, gasHbar, after,
        note: `realised ${signed(edge)} ${fresh.quote.symbol} after gas; premium ${signed(fresh.premiumBps / 100)}% → ${after ? signed(after.premiumBps / 100) : "?"}%`,
        trade: { action: p.action, shares: p.shares, got, edge: r2(edge), before: { premiumBps: Math.round(fresh.premiumBps) }, after: after ? { premiumBps: Math.round(after.premiumBps) } : null },
      };
    };

    const results = [];
    for (const { w, lv, dec, paidBrief } of decided) {
      const scored = {
        rebalance: scoreRebalance(dec.rebalance, fresh, lv.rebalance.limit),
        keeper: scoreKeeper(dec.keeper, fresh, lv.keeper.limit, gasQ("keeper")),
      };
      const final = {};
      for (const job of ["rebalance", "keeper"]) {
        let r;
        try {
          r = await realTrade({ w, lv, job, dec: dec[job], scored: scored[job], paidBrief });
        } catch (e) {
          r = { mode: "paper", score: scored[job].score, note: scored[job].note, paperWhy: `could not trade: ${preview(e?.message ?? String(e), 100)}` };
        }
        if (r.sent?.length) {
          const t = await post(
            client,
            config.board,
            { type: "trade", desk: id, agent: w.name, job, txId: r.sent.at(-1).txId, txIds: r.sent.map((s) => s.txId), confirmed: r.sent.every((s) => s.ok), gasHbar: r2(r.gasHbar ?? 0), ...(r.trade ?? {}), note: r.note.slice(0, 110) },
            out,
          );
          if (r.trade && w.agentId !== null && w.agentId !== undefined) {
            try {
              reputationContract ??= await contractIdOf(config.mirror, REPUTATION_REGISTRY, fetchImpl);
              const fb = await feedbackImpl({
                sdk: client.sdk,
                client: client.raw,
                contractId: reputationContract,
                agentId: w.agentId,
                score: r.score,
                feedbackURI: `${config.mirror}/api/v1/topics/${config.board}/messages/${t.sequence}`,
                tag1: "execution",
                tag2: `h10x-desk-${job}`,
              });
              r.feedbackTx = fb.txId;
              out(`  ERC-8004 feedback for ${w.name}'s ${job}: ${(fb.value / 100).toFixed(2)}`);
            } catch (e) {
              out(`  ✗ ERC-8004 feedback: ${preview(e?.message ?? String(e), 160)}`);
            }
          }
        }
        final[job] = r;
      }
      out(`  ${w.name}: rebalance ${final.rebalance.score} ${final.rebalance.mode} (${final.rebalance.note}) · keeper ${final.keeper.score} ${final.keeper.mode} (${final.keeper.note})`);
      const entry = (job) => ({
        score: final[job].score,
        mode: final[job].mode,
        level: lv[job].name,
        note: final[job].note.slice(0, 110),
        ...(final[job].paperWhy ? { why: final[job].paperWhy.slice(0, 60) } : {}),
        ...(final[job].feedbackTx ? { feedbackTx: final[job].feedbackTx } : {}),
      });
      await post(client, config.board, { type: "desk-score", desk: id, agent: w.name, rebalance: entry("rebalance"), keeper: entry("keeper") }, out);
      results.push({ agent: w.name, ...final });
    }
    out(`\nDesk ${id} done · https://hashscan.io/testnet/topic/${config.board}`);
    return { id, snap, results };
  } finally {
    if (shop) await shop.close();
    client.close();
  }
}

// Once, for the keeper: associate the basket and H10X, approve the vault and the V2 router, and optionally redeem
// some H10X into components to issue from later.
export async function keeperSetup({ config = loadConfig(), out = console.log, home, sdk, fetchImpl = globalThis.fetch, redeem = 0, readKey = (file) => fs.readFileSync(file, "utf8").trim(), now = Date.now, settleMs = 8_000 } = {}) {
  const desk = config.desk;
  const w = loadTeam(config, home).find((x) => x.name === desk.keeper);
  if (!w?.keyFile || !w.payout || !w.evmAddress) throw new Error(`${desk.keeper}: no account or key`);
  const S = sdk ?? (await loadSdk());
  const call = mirrorCaller(config.mirror, fetchImpl);
  const snap = await readDesk({ mirror: config.mirror, desk, fetchImpl, call, now });
  const held = await inventoryOf(config.mirror, w.payout, fetchImpl);
  const tokens = [...snap.components.map((c) => c.id), snap.h10x.id];
  const missing = tokens.filter((t) => held[t] === undefined);
  // Approvals cost about 1 HBAR each on testnet: only when some are missing
  const approved = keeperReady(snap, await allowancesOf(config.mirror, w.payout, fetchImpl)).ok;
  if (missing.length || !approved) {
    out(`${w.name} (${w.payout}): ${missing.length ? `associating ${missing.length} token(s)` : "basket already associated"}${approved ? "" : ", approving the vault and the V2 router"}…`);
    const done = await setupKeeper({ sdk: S, accountId: w.payout, keyDer: readKey(w.keyFile), associateTokens: missing, components: approved ? null : snap.components.map((c) => c.id), vaultId: snap.vault.id, routerV2Id: idOfEvm(snap.vault.routerV2), quoteId: snap.quote.id, h10xId: snap.h10x.id });
    for (const d of done) out(`  ✓ ${d.what} · ${d.txId}`);
  } else {
    out(`${w.name} (${w.payout}): basket associated and approvals in place`);
  }
  if (redeem > 0) {
    const shares = BigInt(Math.round(redeem * 10 ** snap.h10x.decimals));
    const have = BigInt((await inventoryOf(config.mirror, w.payout, fetchImpl))[snap.h10x.id] ?? 0);
    if (have < shares) throw new Error(`${w.name} holds ${Number(have) / 10 ** snap.h10x.decimals} H10X; send it some first`);
    const outs = await quoteRedeem(call, evmOf(snap.vault.id), shares);
    const step = { what: "redeem", contract: snap.vault.id, gas: 450_000, data: encodeRedeem({ shares, minAmountsOut: outs.map((a) => (a * 99n) / 100n), to: w.evmAddress, configVersion: snap.vault.configVersion }) };
    const r = await sendCall({ sdk: S, accountId: w.payout, keyDer: readKey(w.keyFile), step });
    out(`  ${r.ok ? "✓" : "✗"} redeem ${redeem} H10X into components · ${r.status} · ${r.txId}`);
  }
  out("  (waiting for the mirror node…)");
  await new Promise((r) => setTimeout(r, settleMs));
  await printInventory({ config, out, fetchImpl, snap, w });
}

export async function printInventory({ config = loadConfig(), out = console.log, fetchImpl = globalThis.fetch, snap, w, home } = {}) {
  const desk = config.desk;
  w ??= loadTeam(config, home).find((x) => x.name === desk.keeper);
  snap ??= await readDesk({ mirror: config.mirror, desk, fetchImpl });
  const held = await inventoryOf(config.mirror, w.payout, fetchImpl);
  const allowances = await allowancesOf(config.mirror, w.payout, fetchImpl);
  const fmtAmt = (raw, d) => (Number(raw ?? 0) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: 6 });
  out(`${w.name} (${w.payout}) holds:`);
  out(`  H10X ${fmtAmt(held[snap.h10x.id], snap.h10x.decimals)} · ${snap.quote.symbol} ${fmtAmt(held[snap.quote.id], snap.quote.decimals)} · ${(await hbarOf(config.mirror, w.payout, fetchImpl)).toFixed(2)} HBAR for gas`);
  for (const c of snap.components.filter((x) => !x.isQuote)) out(`  ${c.symbol.padEnd(9)} ${fmtAmt(held[c.id], c.decimals)}`);
  const ready = keeperReady(snap, allowances);
  out(ready.ok ? "  ✓ approvals in place for the vault and the V2 router" : `  • missing approvals: ${ready.missing.length} (desk.mjs setup-keeper)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const [cmd, ...rest] = process.argv.slice(2);
    const config = loadConfig();
    if (cmd === "state" && !rest.length) {
      const snap = await readDesk({ mirror: config.mirror, desk: config.desk });
      printDesk(snap, console.log, { gasQ: Number(config.desk.gasHbar?.keeper ?? 0) });
    } else if (cmd === "round" && !rest.length) {
      await deskRound({ config });
    } else if (cmd === "inventory" && !rest.length) {
      await printInventory({ config });
    } else if (cmd === "setup-keeper" && (rest.length === 0 || (rest.length === 2 && rest[0] === "--redeem" && /^\d+(\.\d+)?$/.test(rest[1])))) {
      await keeperSetup({ config, redeem: rest.length ? Number(rest[1]) : 0 });
    } else {
      throw new Error("Usage: desk.mjs state | round | inventory | setup-keeper [--redeem N]");
    }
  })().catch((e) => {
    console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
    process.exitCode = 1;
  });
}
