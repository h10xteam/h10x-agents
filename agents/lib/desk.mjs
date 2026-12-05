// The H10X Index desk: what the agents look at before they decide.
//   - the testnet vault's basket against its target weights
//   - what its backing is worth at the mid prices of the SaucerSwap V1 pools it trades in (the NAV)
//   - where H10X trades in its SaucerSwap V2 pool, and what issuing-and-selling or buying-and-redeeming would pay
// Everything is read through the mirror node's contracts/call, so anyone can check the same numbers.

import { addr, addressOf, arrayAt, big, bytesData, evmOf, idOfEvm, int24, sameAddress, uint, v2Path, words } from "./abi.mjs";

export const SEL = {
  getBasket: "cd6ef2b0",
  totalSupply: "18160ddd",
  mintFeeBps: "97c8bcc1",
  redeemFeeBps: "09f6442c",
  maxTradeBps: "4656988b",
  configVersion: "dd64d24d",
  issuancePaused: "c691af92",
  rebalancer: "01d22ccd",
  routerV1: "714981e0",
  routerV2: "502f7446",
  factory: "c45a0155",
  getPair: "e6a43905",
  getReserves: "0902f1ac",
  slot0: "3850c7bd",
  token0: "0dfe1681",
  quoteExactInput: "cdca1753",
};

export const DEFAULT_LADDER = [1, 5, 10, 20, 40]; // H10X shares quoted for the keeper
const BPS = 10_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (x) => Math.round(x * 100) / 100;
const r6 = (x) => Math.round(x * 1e6) / 1e6;

// eth_call through the mirror node. The public testnet mirror rate-limits bursts (429), and now and then
// answers 5xx or times out: back off and try again. Any other 4xx is a real answer (a revert, a bad
// request), so it fails at once.
export const transientStatus = (status) => status === 429 || status >= 500;

export function mirrorCaller(mirror, fetchImpl = globalThis.fetch, { retries = 4, delayMs = 1_500 } = {}) {
  const once = async (to, data) => {
    let res;
    try {
      res = await fetchImpl(`${mirror}/api/v1/contracts/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to, data: data.startsWith("0x") ? data : `0x${data}`, block: "latest", estimate: false }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return { result: (await res.json()).result ?? "0x" };
    } catch (e) {
      // a timeout, a dropped connection or a cut-off body: worth another try
      return { retry: e?.name === "TimeoutError" ? "timed out" : (e?.message ?? String(e)) };
    }
    const text = await res.text().catch(() => "");
    const why = `HTTP ${res.status} ${text.slice(0, 160)}`.trim();
    return transientStatus(res.status) ? { retry: why } : { fail: why };
  };
  return async (to, data) => {
    for (let attempt = 0; ; attempt++) {
      const r = await once(to, data);
      if ("result" in r) return r.result;
      if (r.retry && attempt < retries) {
        await sleep(delayMs * (attempt + 1));
        continue;
      }
      throw new Error(`contracts/call to ${to} failed${attempt ? ` after ${attempt + 1} tries` : ""}: ${r.retry ?? r.fail}`);
    }
  };
}

// SaucerSwap V1 (Uniswap V2 formula, 0.3% fee)
export function v1Out(amountIn, reserveIn, reserveOut) {
  const a = BigInt(amountIn) * 997n;
  return (a * BigInt(reserveOut)) / (BigInt(reserveIn) * 1000n + a);
}

async function tokenInfo(id, desk, mirror, fetchImpl) {
  const known = desk.tokens?.[id];
  if (known && Number.isInteger(known.decimals)) return { symbol: known.symbol ?? id, decimals: known.decimals };
  const res = await fetchImpl(`${mirror}/api/v1/tokens/${id}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for token ${id}`);
  const t = await res.json();
  return { symbol: t.symbol ?? id, decimals: Number(t.decimals) };
}

const quoteData = (pathHex, amountIn) => `0x${SEL.quoteExactInput}${uint(0x40)}${uint(amountIn)}${bytesData(pathHex)}`;

// Reads the desk from the chain. `call(to, data)` returns the hex result of an eth_call.
export async function readDesk({ mirror, desk, fetchImpl = globalThis.fetch, call = mirrorCaller(mirror, fetchImpl), now = Date.now, ladder = desk.ladder ?? DEFAULT_LADDER }) {
  const V = evmOf(desk.vault);
  const Q = evmOf(desk.quote);
  const H = evmOf(desk.h10x);
  const view = async (sel, to = V) => words(await call(to, `0x${sel}`));

  const basketHex = await call(V, `0x${SEL.getBasket}`);
  const bw = words(basketHex);
  const tokens = arrayAt(basketHex, big(bw[0]), "address");
  const targets = arrayAt(basketHex, big(bw[1])).map(Number);
  const balances = arrayAt(basketHex, big(bw[2]));
  if (!tokens.length || tokens.length !== targets.length || tokens.length !== balances.length) throw new Error("The vault returned an empty or uneven basket");

  const vault = {
    id: desk.vault,
    supply: big((await view(SEL.totalSupply))[0]).toString(),
    mintFeeBps: Number(big((await view(SEL.mintFeeBps))[0])),
    redeemFeeBps: Number(big((await view(SEL.redeemFeeBps))[0])),
    maxTradeBps: Number(big((await view(SEL.maxTradeBps))[0])),
    configVersion: big((await view(SEL.configVersion))[0]).toString(),
    paused: big((await view(SEL.issuancePaused))[0]) !== 0n,
    rebalancer: addressOf((await view(SEL.rebalancer))[0]),
  };
  const routerV1 = addressOf((await view(SEL.routerV1))[0]);
  const factory = addressOf((await view(SEL.factory, routerV1))[0]);
  vault.routerV1 = routerV1;
  vault.routerV2 = addressOf((await view(SEL.routerV2))[0]);

  const quoteInfo = await tokenInfo(desk.quote, desk, mirror, fetchImpl);
  const h10xInfo = await tokenInfo(desk.h10x, desk, mirror, fetchImpl);
  const components = [];
  for (let i = 0; i < tokens.length; i++) {
    const id = idOfEvm(tokens[i]);
    const info = await tokenInfo(id, desk, mirror, fetchImpl);
    const c = { id, evm: tokens[i], symbol: info.symbol, decimals: info.decimals, targetBps: targets[i], balance: balances[i].toString() };
    if (sameAddress(tokens[i], Q)) {
      c.reserveQ = null;
      c.reserveC = null;
    } else {
      const pair = addressOf(words(await call(factory, `0x${SEL.getPair}${addr(tokens[i])}${addr(Q)}`))[0]);
      if (/^0x0{40}$/.test(pair)) throw new Error(`No SaucerSwap V1 pool for ${info.symbol} against ${quoteInfo.symbol}`);
      const rw = await view(SEL.getReserves, pair);
      const qIsToken0 = BigInt(Q) < BigInt(tokens[i]);
      c.pair = pair;
      c.reserveQ = big(qIsToken0 ? rw[0] : rw[1]).toString();
      c.reserveC = big(qIsToken0 ? rw[1] : rw[0]).toString();
    }
    components.push(c);
  }

  const pool = { evm: desk.pool, fee: desk.poolFee };
  const s0 = await view(SEL.slot0, desk.pool);
  pool.sqrtPriceX96 = big(s0[0]).toString();
  pool.tick = int24(s0[1]);
  pool.h10xIsToken1 = sameAddress(addressOf((await view(SEL.token0, desk.pool))[0]), Q);

  const raw = { at: now(), vault, quote: { id: desk.quote, ...quoteInfo }, h10x: { id: desk.h10x, ...h10xInfo }, components, pool };
  const snap = deskMath(raw);

  // The keeper's ladder, quoted by SaucerSwap's QuoterV2 (exact, with the pool's fee and price impact)
  const quoter = evmOf(desk.quoterV2);
  const unitH = 10n ** BigInt(h10xInfo.decimals);
  const unitQ = 10n ** BigInt(quoteInfo.decimals);
  snap.keeper = { ladder: [] };
  for (const shares of ladder) {
    const sellIn = (BigInt(shares) * unitH * BigInt(BPS - vault.mintFeeBps)) / BigInt(BPS);
    const buyIn = BigInt(Math.round(shares * snap.pool.price * Number(unitQ)));
    const sellOut = big(words(await call(quoter, quoteData(v2Path(H, desk.poolFee, Q), sellIn)))[0]);
    const buyOut = big(words(await call(quoter, quoteData(v2Path(Q, desk.poolFee, H), buyIn)))[0]);
    snap.keeper.ladder.push({ shares, sellIn: sellIn.toString(), sellOut: sellOut.toString(), buyIn: buyIn.toString(), buyOut: buyOut.toString() });
  }
  return snap;
}

// Prices, values, weights, NAV, premium and distance to target, from the raw reads.
export function deskMath(raw) {
  const dq = raw.quote.decimals;
  const dh = raw.h10x.decimals;
  const supply = BigInt(raw.vault.supply);
  const unitH = 10n ** BigInt(dh);
  const components = raw.components.map((c) => {
    const isQuote = c.reserveQ === null || c.reserveQ === undefined;
    // quote raw per component raw, at the pool's mid price
    const priceRaw = isQuote ? 1 : Number(c.reserveQ) / Number(c.reserveC);
    const backing = supply > 0n ? (BigInt(c.balance) * unitH) / supply : 0n; // component raw per whole share
    const valuePerShare = (Number(backing) * priceRaw) / 10 ** dq;
    return {
      ...c,
      isQuote,
      priceRaw,
      price: priceRaw * 10 ** (c.decimals - dq), // quote per whole token
      backing: backing.toString(),
      valuePerShare,
      depthQ: isQuote ? null : Number(c.reserveQ) / 10 ** dq,
    };
  });
  const navPerShare = components.reduce((s, c) => s + c.valuePerShare, 0);
  let te = 0;
  for (const c of components) {
    c.weightBps = navPerShare > 0 ? (c.valuePerShare / navPerShare) * BPS : 0;
    c.devBps = c.weightBps - c.targetBps;
    te += Math.abs(c.devBps);
  }
  // V2: price = (sqrtPriceX96 / 2^96)^2 = token1 raw per token0 raw
  const sq = Number(BigInt(raw.pool.sqrtPriceX96)) / 2 ** 96;
  const p10 = sq * sq;
  const qPerHRaw = raw.pool.h10xIsToken1 ? 1 / p10 : p10;
  const price = qPerHRaw * 10 ** (dh - dq);
  const navTotal = (navPerShare * Number(supply)) / 10 ** dh;
  return {
    at: raw.at,
    vault: raw.vault,
    quote: raw.quote,
    h10x: raw.h10x,
    components,
    nav: { perShare: navPerShare, total: navTotal },
    pool: { ...raw.pool, price },
    premiumBps: navPerShare > 0 ? (price / navPerShare - 1) * BPS : 0,
    teBps: te / 2,
  };
}

export const bySymbol = (snap, symbol) => snap.components.find((c) => c.symbol === symbol || c.id === symbol) ?? null;

// What a rebalance of `valueQ` (in the quote token, at mid) from one component into another would get, through the
// vault's V1 router: path via the quote token unless one side is the quote token itself.
export function quoteRebalance(snap, sellSym, buySym, valueQ) {
  const sell = bySymbol(snap, sellSym);
  const buy = bySymbol(snap, buySym);
  if (!sell || !buy || sell === buy || !(valueQ > 0)) return null;
  const amountIn = BigInt(Math.floor((valueQ / sell.price) * 10 ** sell.decimals));
  if (amountIn <= 0n) return null;
  let x = amountIn;
  const path = [sell.evm];
  if (!sell.isQuote) x = v1Out(x, sell.reserveC, sell.reserveQ);
  if (!sell.isQuote && !buy.isQuote) path.push(evmOf(snap.quote.id));
  if (!buy.isQuote) x = v1Out(x, buy.reserveQ, buy.reserveC);
  path.push(buy.evm);
  const valueIn = (Number(amountIn) * sell.priceRaw) / 10 ** snap.quote.decimals;
  const valueOut = (Number(x) * buy.priceRaw) / 10 ** snap.quote.decimals;
  const maxIn = (BigInt(sell.balance) * BigInt(snap.vault.maxTradeBps)) / BigInt(BPS);
  return {
    sell: sell.symbol,
    buy: buy.symbol,
    amountIn: amountIn.toString(),
    amountOut: x.toString(),
    path,
    hops: path.length - 1,
    valueIn,
    valueOut,
    costBps: valueIn > 0 ? (1 - valueOut / valueIn) * BPS : 0,
    overContract: amountIn > maxIn,
  };
}

// Overweight × underweight pairs, the most useful first. needQ: what moving it all back to target is worth.
export function rebalancePairs(snap) {
  const over = snap.components.filter((c) => c.devBps > 0);
  const under = snap.components.filter((c) => c.devBps < 0);
  const pairs = [];
  for (const o of over) for (const u of under) {
    const needBps = Math.min(o.devBps, -u.devBps);
    pairs.push({ sell: o.symbol, buy: u.symbol, needBps, needQ: (needBps / BPS) * snap.nav.total });
  }
  return pairs.sort((a, b) => b.needBps - a.needBps);
}

// The largest value (within maxValue) this pair can trade at no more than maxCostBps, by bisection on the quote.
export function largestGoodSize(snap, sell, buy, maxValue, maxCostBps) {
  const q = quoteRebalance(snap, sell, buy, maxValue);
  if (q && q.costBps <= maxCostBps) return maxValue;
  let lo = 0;
  let hi = maxValue;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    const m = quoteRebalance(snap, sell, buy, mid);
    if (m && m.costBps <= maxCostBps) lo = mid;
    else hi = mid;
  }
  return lo;
}

// Keeper economics per ladder row, in the quote token (gas counted at 1 quote token per HBAR on testnet).
//   issue & sell: the vault takes `shares` worth of components (valued at NAV) and gives shares minus the mint fee,
//   which are sold in the pool.
//   buy & redeem: buy H10X in the pool, redeem it (minus the redeem fee) for components worth NAV.
export function keeperRows(snap, gasQ = 0) {
  const uq = 10 ** snap.quote.decimals;
  const uh = 10 ** snap.h10x.decimals;
  return (snap.keeper?.ladder ?? []).map((r) => {
    const issueEdge = Number(r.sellOut) / uq - r.shares * snap.nav.perShare - gasQ;
    const redeemEdge = (Number(r.buyOut) / uh) * (1 - snap.vault.redeemFeeBps / BPS) * snap.nav.perShare - Number(r.buyIn) / uq - gasQ;
    return { shares: r.shares, issueEdge, redeemEdge };
  });
}

// The compact desk view published on the board (one HCS message).
export function deskSummary(snap) {
  return {
    nav: r6(snap.nav.perShare),
    price: r6(snap.pool.price),
    premiumBps: Math.round(snap.premiumBps),
    teBps: Math.round(snap.teBps),
    w: Object.fromEntries(snap.components.map((c) => [c.symbol, [Math.round(c.weightBps), c.targetBps]])),
    paused: snap.vault.paused,
  };
}

export const fmt = { r2, r6 };
