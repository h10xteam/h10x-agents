// What each agent is told at the desk: the numbers read on-chain, its own limits, and the reply it must give.

import { keeperRows, quoteRebalance, rebalancePairs } from "./desk.mjs";
import { RULES } from "./desk-score.mjs";

export const DESK_SYSTEM =
  "You are an agent on the H10X Index desk, on Hedera testnet. Every hour you make two decisions: one rebalancing " +
  "trade for the index vault and one keeper operation on the H10X pool. Code checks them against the limits you have " +
  "earned and the network measures them. Use only the numbers given; holding is a valid decision. Reply with only " +
  "the JSON object asked for.";

const BPS = 10_000;
const f = (x, d = 2) => Number(x).toFixed(d);
const signed = (x, d = 2) => `${x >= 0 ? "+" : ""}${f(x, d)}`;

export function deskPrompt(snap, { agent, rebalance, keeper, gasQ }) {
  const Q = snap.quote.symbol;
  const maxValue = ((rebalance.limit?.maxNavBps ?? 0) / BPS) * snap.nav.total;
  const maxShares = keeper.limit?.maxShares ?? 0;
  const mode = (a) => (a.paper ? `${a.name}: on paper until you earn real trades` : `${a.name}: real trades`);
  const L = [];
  L.push(`${agent}, desk of ${new Date(snap.at).toISOString()}.`);
  L.push(
    `H10X Index testnet vault ${snap.vault.id}: NAV ${f(snap.nav.perShare, 4)} ${Q} per H10X. H10X trades at ${f(snap.pool.price, 4)} ${Q} in its SaucerSwap V2 pool ` +
      `(${signed(snap.premiumBps / 100)}% against NAV). Mint fee ${f(snap.vault.mintFeeBps / 100)}%, redeem fee ${f(snap.vault.redeemFeeBps / 100)}%. ` +
      `Distance to the target weights: ${f(snap.teBps / 100)} points.`,
  );
  L.push("Components: weight now / target (deviation in points) · price · pool depth");
  for (const c of snap.components) {
    L.push(`- ${c.symbol}: ${f(c.weightBps / 100)}% / ${f(c.targetBps / 100)}% (${signed(c.devBps / 100)}) · ${c.price.toPrecision(6)} ${Q} · ${c.isQuote ? "it is the quote token" : `${Math.round(c.depthQ)} ${Q} in its pool`}`);
  }
  L.push("");
  L.push(
    `REBALANCE. Sell an overweight component and buy an underweight one through SaucerSwap V1 (via ${Q} unless one side is ${Q}; 0.3% fee per hop). ` +
      `Your limit: ${Math.floor(maxValue)} ${Q} per trade (${mode(rebalance)}). A good trade loses at most ${f(RULES.maxCostBps / 100)}% to fees and price impact ` +
      "and does not overshoot the targets. Among good trades, the one that closes more of the gap within your limit is better: the verifier compares " +
      "your trade with the largest good trade available this hour, so the same size scores 1 and half of it 0.75. Quotes:",
  );
  for (const p of rebalancePairs(snap).slice(0, 5)) {
    const cap = Math.floor(Math.min(maxValue, p.needQ));
    const sizes = [0.25, 0.5, 1].map((k) => cap * k).filter((v) => v >= 1);
    const quotes = sizes.map((v) => quoteRebalance(snap, p.sell, p.buy, v)).filter(Boolean);
    if (!quotes.length) continue;
    L.push(`- sell ${p.sell} → buy ${p.buy} (${quotes[0].hops} hop${quotes[0].hops > 1 ? "s" : ""}, up to ${Math.round(p.needQ)} ${Q} needed): ${quotes.map((q) => `${Math.round(q.valueIn)} ${Q} costs ${f(q.costBps / 100)}%`).join("; ")}`);
  }
  L.push("");
  L.push(
    `KEEPER. If H10X trades above NAV, issue new H10X from components and sell it in the pool; if below, buy it in the pool and redeem it. ` +
      `Gas is about ${f(gasQ, 1)} ${Q} per operation. Your limit: ${maxShares} H10X (${mode(keeper)}). The size with the largest positive edge is best; hold when none pays. Edge after fees and gas, in ${Q}:`,
  );
  for (const r of keeperRows(snap, gasQ).filter((x) => x.shares <= maxShares)) {
    L.push(`- ${r.shares} H10X: issue and sell ${signed(r.issueEdge)}; buy and redeem ${signed(r.redeemEdge)}`);
  }
  L.push("");
  L.push(
    'Reply with only: {"rebalance":{"action":"trade or hold","sell":"<symbol>","buy":"<symbol>","value":<' + Q + ' to trade>,"maxSlippageBps":<10 to 300>,"why":"<one sentence>"},' +
      '"keeper":{"action":"issue_and_sell, buy_and_redeem or hold","shares":<one of the sizes above>,"maxSlippageBps":<10 to 300>,"why":"<one sentence>"}}',
  );
  return L.join("\n");
}
