// How the verifier scores the desk decisions. Code, not an LLM: every number comes from the desk as read on-chain.
//
// Rebalancer: how much of the best improvement available this hour the trade delivers.
//   - hold is right when the index is within 1 point of its targets, or when nothing can be moved for ≤ 1.5% cost
//   - a trade must sell an overweight component, buy an underweight one, stay inside the agent's limit and the
//     vault's cap, and not overshoot the targets
//   - score = (0.5 + 0.5 · moved / best movable) · cost factor; the cost factor falls from 1 at 1.5% of fees and price
//     impact to 0.5 at 3%, and a trade above 3% scores 0.2
// Keeper: whether issuing-and-selling or buying-and-redeeming pays after fees and gas, and how much of the best edge
// the chosen size captures.
//   - hold is right when nothing pays; a trade that loses scores 0.2
//   - score = 0.6 + 0.4 · edge / best edge for a paying trade

import { keeperRows, largestGoodSize, quoteRebalance, rebalancePairs } from "./desk.mjs";

export const RULES = { holdBelowTeBps: 100, maxCostBps: 150, badCostBps: 300, overshoot: 1.25, minSlipBps: 10, maxSlipBps: 300, minUseful: 0.1 };
const BPS = 10_000;
const r2 = (x) => Math.round(x * 100) / 100;
const pct = (bps) => `${(bps / 100).toFixed(2)}%`;
const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const text = (v, n = 140) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

// The model's reply → two clean decisions (anything unusable becomes "invalid", which scores 0)
export function normaliseDecision(reply) {
  const r = reply?.rebalance ?? {};
  const k = reply?.keeper ?? {};
  const rebalance = { action: ["trade", "hold"].includes(r.action) ? r.action : "invalid", why: text(r.why) };
  if (rebalance.action === "trade") Object.assign(rebalance, { sell: text(r.sell, 20), buy: text(r.buy, 20), value: num(r.value), slip: num(r.maxSlippageBps ?? r.slip) });
  const keeper = { action: ["issue_and_sell", "buy_and_redeem", "hold"].includes(k.action) ? k.action : "invalid", why: text(k.why) };
  if (keeper.action !== "hold" && keeper.action !== "invalid") Object.assign(keeper, { shares: num(k.shares), slip: num(k.maxSlippageBps ?? k.slip) });
  return { rebalance, keeper };
}

const slipOk = (s) => Number.isFinite(s) && s >= RULES.minSlipBps && s <= RULES.maxSlipBps;

// The best that could be moved this hour within the limit at ≤ 1.5% cost, over the most useful pairs.
export function bestRebalance(snap, maxValue) {
  let best = null;
  for (const p of rebalancePairs(snap).slice(0, 8)) {
    const movable = largestGoodSize(snap, p.sell, p.buy, Math.min(maxValue, p.needQ), RULES.maxCostBps);
    if (!best || movable > best.movable) best = { ...p, movable };
  }
  return best;
}

// A trade at the limit as the agent was told it (a whole number of quote tokens) is within the limit.
export const overLimit = (value, maxValue) => value > Math.max(maxValue * 1.001, Math.ceil(maxValue));

export function scoreRebalance(dec, snap, limit) {
  const Q = snap.quote.symbol;
  const maxValue = ((limit?.maxNavBps ?? 0) / BPS) * snap.nav.total;
  const best = bestRebalance(snap, maxValue);
  const useful = best && best.movable >= maxValue * RULES.minUseful;
  if (dec.action === "hold") {
    if (snap.teBps < RULES.holdBelowTeBps) return { score: 1, note: "within 1 point of the targets: nothing to do" };
    if (!useful) return { score: 1, note: "nothing could be moved for 1.5% or less" };
    return { score: 0.5, note: `held while ${best.sell}→${best.buy} could move ${Math.round(best.movable)} ${Q} for 1.5% or less` };
  }
  if (dec.action !== "trade") return { score: 0, note: "no usable decision" };
  const q = quoteRebalance(snap, dec.sell, dec.buy, dec.value);
  if (!q) return { score: 0, note: "unknown tokens or amount" };
  if (!slipOk(dec.slip)) return { score: 0, note: "slippage outside 0.1–3%" };
  if (overLimit(dec.value, maxValue)) return { score: 0, note: `over its limit of ${Math.floor(maxValue)} ${Q}` };
  if (q.overContract) return { score: 0, note: "over the vault's per-trade cap" };
  const sell = snap.components.find((c) => c.symbol === q.sell);
  const buy = snap.components.find((c) => c.symbol === q.buy);
  if (!(sell.devBps > 0 && buy.devBps < 0)) return { score: 0.1, note: "moves the index away from its targets" };
  const needQ = (Math.min(sell.devBps, -buy.devBps) / BPS) * snap.nav.total;
  if (dec.value > needQ * RULES.overshoot) return { score: 0.3, note: "overshoots the targets" };
  if (q.costBps > RULES.badCostBps) return { score: 0.2, note: `${pct(q.costBps)} lost to fees and price impact` };
  const costFactor = q.costBps <= RULES.maxCostBps ? 1 : 1 - (0.5 * (q.costBps - RULES.maxCostBps)) / (RULES.badCostBps - RULES.maxCostBps);
  const moved = Math.min(dec.value, needQ);
  const quality = best?.movable > 0 ? Math.min(1, moved / best.movable) : 1;
  return {
    score: r2((0.5 + 0.5 * quality) * costFactor),
    note: `${q.hops} hop${q.hops > 1 ? "s" : ""}, ${pct(q.costBps)} cost, ${Math.round(quality * 100)}% of the best move`,
    quote: q,
  };
}

export function bestKeeper(snap, maxShares, gasQ) {
  let best = { edge: 0, action: "hold", shares: 0 };
  for (const r of keeperRows(snap, gasQ).filter((x) => x.shares <= maxShares)) {
    if (r.issueEdge > best.edge) best = { edge: r.issueEdge, action: "issue_and_sell", shares: r.shares };
    if (r.redeemEdge > best.edge) best = { edge: r.redeemEdge, action: "buy_and_redeem", shares: r.shares };
  }
  return best;
}

export function scoreKeeper(dec, snap, limit, gasQ) {
  const Q = snap.quote.symbol;
  const maxShares = limit?.maxShares ?? 0;
  const best = bestKeeper(snap, maxShares, gasQ);
  const say = (b) => `${b.action === "issue_and_sell" ? "issue and sell" : "buy and redeem"} ${b.shares} H10X`;
  if (dec.action === "hold") {
    return best.edge > 0 ? { score: 0.5, note: `held while ${say(best)} would earn ${best.edge.toFixed(2)} ${Q}` } : { score: 1, note: "nothing pays after fees and gas" };
  }
  if (dec.action !== "issue_and_sell" && dec.action !== "buy_and_redeem") return { score: 0, note: "no usable decision" };
  if (!slipOk(dec.slip)) return { score: 0, note: "slippage outside 0.1–3%" };
  if (!(dec.shares > 0) || dec.shares > maxShares) return { score: 0, note: `over its limit of ${maxShares} H10X` };
  const row = keeperRows(snap, gasQ).find((r) => r.shares === dec.shares);
  if (!row) return { score: 0, note: "not one of the quoted sizes" };
  const edge = dec.action === "issue_and_sell" ? row.issueEdge : row.redeemEdge;
  if (best.edge <= 0) return { score: 0.2, note: `would lose ${(-edge).toFixed(2)} ${Q} after fees and gas` };
  if (edge <= 0) return { score: dec.action === best.action ? 0.3 : 0, note: dec.action === best.action ? "right way, but this size loses after gas" : "the wrong way round" };
  return { score: r2(0.6 + 0.4 * Math.min(1, edge / best.edge)), note: `earns ${edge.toFixed(2)} ${Q}; the best was ${say(best)} for ${best.edge.toFixed(2)}`, edge };
}
