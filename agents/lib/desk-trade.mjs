// Real desk trades, signed by the agent's own account (testnet only).
//   - Rebalancer: the vault's rebalanceV1, which only the vault's rebalancer may call. The vault itself caps each
//     trade at maxTradeBps of the token's balance and checks the minimum out.
//   - Keeper: issue H10X from its own components and sell it in the H10X pool, or buy H10X in the pool and redeem it.
// Every call is built here, checked before signing (contract, function, tokens, amount against the agent's limit,
// minimum out from a fresh quote, deadline), confirmed with a consensus node's record, and measured afterwards.

import { addr, addressArray, addressOf, arrayAt, big, bytesData, evmOf, idOfEvm, sameAddress, strip, uint, v2Path, words } from "./abi.mjs";
import { overLimit } from "./desk-score.mjs";

export const TSEL = {
  rebalanceV1: "22a912c6",
  issue: "a3a25335",
  redeem: "1524b321",
  quoteIssue: "092118e2",
  quoteRedeem: "2711be44",
  getAmountsOut: "d06ca61f",
  exactInput: "c04b8d59",
  quoteExactInput: "cdca1753",
};
export const GAS = { rebalance: 2_000_000, issue: 450_000, redeem: 450_000, swap: 300_000 };
export const DEADLINE_S = 300;
const BPS = 10_000n;
export const ALLOWANCE = 9_000_000_000_000_000; // raw units; far above any inventory, below int64
const SETUP_MAX_FEE_TINYBARS = 3_000_000_000; // 30 HBAR ceiling: associating ten tokens costs more than the SDK default allows

// ── encoders ────────────────────────────────────────────────────────────────────────────────────────────────────
export const encodeRebalanceV1 = ({ path, amountIn, minAmountOut, deadline }) =>
  `0x${TSEL.rebalanceV1}${uint(0x80)}${uint(amountIn)}${uint(minAmountOut)}${uint(deadline)}${addressArray(path)}`;

export const encodeIssue = ({ shares, maxAmountsIn, to, configVersion }) =>
  `0x${TSEL.issue}${uint(shares)}${uint(0x80)}${addr(to)}${uint(configVersion)}${uint(maxAmountsIn.length)}${maxAmountsIn.map(uint).join("")}`;

export const encodeRedeem = ({ shares, minAmountsOut, to, skipMask = 0n, configVersion }) =>
  `0x${TSEL.redeem}${uint(shares)}${uint(0xa0)}${addr(to)}${uint(skipMask)}${uint(configVersion)}${uint(minAmountsOut.length)}${minAmountsOut.map(uint).join("")}`;

// SaucerSwap V2 SwapRouter.exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum))
export const encodeExactInput = ({ pathHex, recipient, deadline, amountIn, amountOutMinimum }) =>
  `0x${TSEL.exactInput}${uint(0x20)}${uint(0xa0)}${addr(recipient)}${uint(deadline)}${uint(amountIn)}${uint(amountOutMinimum)}${bytesData(pathHex)}`;

const minOut = (quoted, slipBps) => (BigInt(quoted) * (BPS - BigInt(slipBps))) / BPS;
const ceilWith = (x, slipBps) => (BigInt(x) * (BPS + BigInt(slipBps)) + BPS - 1n) / BPS;

// ── fresh quotes ────────────────────────────────────────────────────────────────────────────────────────────────
export async function quoteV1(call, router, amountIn, path) {
  const hex = await call(router, `0x${TSEL.getAmountsOut}${uint(amountIn)}${uint(0x40)}${addressArray(path)}`);
  const amounts = arrayAt(hex, big(words(hex)[0]));
  return amounts.at(-1);
}
export async function quoteV2(call, quoter, pathHex, amountIn) {
  return big(words(await call(quoter, `0x${TSEL.quoteExactInput}${uint(0x40)}${uint(amountIn)}${bytesData(pathHex)}`))[0]);
}
export async function quoteIssue(call, vault, shares) {
  const hex = await call(vault, `0x${TSEL.quoteIssue}${uint(shares)}`);
  const w = words(hex);
  return { amountsIn: arrayAt(hex, big(w[0])), sharesOut: big(w[1]) };
}
export async function quoteRedeem(call, vault, shares) {
  const hex = await call(vault, `0x${TSEL.quoteRedeem}${uint(shares)}`);
  return arrayAt(hex, big(words(hex)[0]));
}

// ── plans: what will be signed, with the checks that must hold ──────────────────────────────────────────────────
// A rebalance plan from a scored decision: path and amount from the desk, minimum out from the router's own quote.
export async function planRebalance({ call, snap, dec, limit, agentEvm, nowS }) {
  const problems = [];
  if (!sameAddress(snap.vault.rebalancer, agentEvm)) problems.push("not the vault's rebalancer");
  if (snap.vault.paused) problems.push("vault paused");
  const sell = snap.components.find((c) => c.symbol === dec.sell);
  const buy = snap.components.find((c) => c.symbol === dec.buy);
  if (!sell || !buy || sell === buy) problems.push("unknown tokens");
  const maxValue = (Number(limit?.maxNavBps ?? 0) / 10_000) * snap.nav.total;
  if (!(dec.value > 0) || overLimit(dec.value, maxValue)) problems.push(`value outside the limit of ${Math.floor(maxValue)}`);
  if (problems.length) return { ok: false, problems };
  const value = Math.min(dec.value, maxValue); // never more than the limit, even by a rounding
  const amountIn = BigInt(Math.floor((value / sell.price) * 10 ** sell.decimals));
  const capIn = (BigInt(sell.balance) * BigInt(snap.vault.maxTradeBps)) / BPS;
  if (amountIn <= 0n || amountIn > capIn) return { ok: false, problems: ["over the vault's per-trade cap"] };
  const path = sell.isQuote || buy.isQuote ? [sell.evm, buy.evm] : [sell.evm, evmOf(snap.quote.id), buy.evm];
  const quoted = await quoteV1(call, snap.vault.routerV1, amountIn, path);
  const plan = { job: "rebalance", contract: snap.vault.id, gas: GAS.rebalance, amountIn, quoted, minAmountOut: minOut(quoted, dec.slip), path, deadline: nowS + DEADLINE_S, sell: sell.symbol, buy: buy.symbol };
  plan.data = encodeRebalanceV1(plan);
  return { ok: true, plan };
}

// A keeper plan: two calls from the agent's own account, with inventory checked first.
export async function planKeeper({ call, snap, dec, limit, agentEvm, inventory, quoter, routerV2, poolFee, nowS }) {
  const problems = [];
  const shares = Number(dec.shares);
  if (!(shares > 0) || shares > Number(limit?.maxShares ?? 0)) problems.push(`size outside the limit of ${limit?.maxShares ?? 0} H10X`);
  if (snap.vault.paused && dec.action === "issue_and_sell") problems.push("issuance paused");
  if (problems.length) return { ok: false, problems };
  const unitH = 10n ** BigInt(snap.h10x.decimals);
  const H = evmOf(snap.h10x.id);
  const Q = evmOf(snap.quote.id);
  const V = evmOf(snap.vault.id);
  const have = (id) => BigInt(inventory[id] ?? 0);
  const deadline = nowS + DEADLINE_S;
  if (dec.action === "issue_and_sell") {
    const rawShares = BigInt(shares) * unitH;
    const q = await quoteIssue(call, V, rawShares);
    const maxAmountsIn = q.amountsIn.map((a) => ceilWith(a, 20)); // 0.2% headroom for rounding between quote and issue
    const short = snap.components.filter((c, i) => have(c.id) < maxAmountsIn[i]).map((c) => c.symbol);
    if (short.length) return { ok: false, problems: [`not enough ${short.join(", ")} to issue`] };
    const pathHex = v2Path(H, poolFee, Q);
    const quoted = await quoteV2(call, quoter, pathHex, q.sharesOut);
    const steps = [
      { what: "issue", contract: snap.vault.id, gas: GAS.issue, data: encodeIssue({ shares: rawShares, maxAmountsIn, to: agentEvm, configVersion: snap.vault.configVersion }) },
      { what: "sell", contract: routerV2, gas: GAS.swap, data: encodeExactInput({ pathHex, recipient: agentEvm, deadline, amountIn: q.sharesOut, amountOutMinimum: minOut(quoted, dec.slip) }) },
    ];
    return { ok: true, plan: { job: "keeper", action: dec.action, shares, rawShares, amountsIn: q.amountsIn, sharesOut: q.sharesOut, quoted, steps } };
  }
  if (dec.action === "buy_and_redeem") {
    const spend = BigInt(Math.round(shares * snap.pool.price * 10 ** snap.quote.decimals));
    if (have(snap.quote.id) < spend) return { ok: false, problems: [`not enough ${snap.quote.symbol} to buy`] };
    const pathHex = v2Path(Q, poolFee, H);
    const quoted = await quoteV2(call, quoter, pathHex, spend);
    const minShares = minOut(quoted, dec.slip);
    const outs = await quoteRedeem(call, V, minShares);
    const steps = [
      { what: "buy", contract: routerV2, gas: GAS.swap, data: encodeExactInput({ pathHex, recipient: agentEvm, deadline, amountIn: spend, amountOutMinimum: minShares }) },
      { what: "redeem", contract: snap.vault.id, gas: GAS.redeem, data: encodeRedeem({ shares: minShares, minAmountsOut: outs.map((a) => minOut(a, dec.slip)), to: agentEvm, configVersion: snap.vault.configVersion }) },
    ];
    return { ok: true, plan: { job: "keeper", action: dec.action, shares, spend, quoted, redeemShares: minShares, steps } };
  }
  return { ok: false, problems: ["nothing to do"] };
}

// The last check before a call is signed: right network contract, right function, nothing beyond the plan.
export function checkCall(step, { allowed }) {
  const sel = strip(step.data).slice(0, 8);
  const ok = allowed.some((a) => a.contract === step.contract && a.selectors.includes(sel));
  return ok ? { ok: true } : { ok: false, problem: `call ${sel} to ${step.contract} is not allowed` };
}

// ── signing and confirmation ────────────────────────────────────────────────────────────────────────────────────
export async function sendCall({ sdk, accountId, keyDer, step }) {
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(accountId), sdk.PrivateKey.fromStringDer(keyDer));
  try {
    const resp = await new sdk.ContractExecuteTransaction()
      .setContractId(sdk.ContractId.fromString(step.contract))
      .setGas(step.gas)
      .setFunctionParameters(Buffer.from(strip(step.data), "hex"))
      .execute(client);
    const txId = resp.transactionId.toString();
    const record = await new sdk.TransactionRecordQuery().setTransactionId(resp.transactionId).setValidateReceiptStatus(false).execute(client);
    const status = record.receipt?.status?.toString?.() ?? "UNKNOWN";
    const result = record.contractFunctionResult;
    return {
      txId,
      status,
      ok: status === "SUCCESS" && !result?.errorMessage,
      returned: result?.bytes ? Buffer.from(result.bytes).toString("hex") : "",
      error: result?.errorMessage || null,
      feeTinybars: record.transactionFee?.toTinybars?.()?.toString?.() ?? null,
    };
  } finally {
    client.close();
  }
}

// What the keeper holds: token balances from the mirror node.
export async function inventoryOf(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}/tokens?limit=100`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} reading ${accountId}'s tokens`);
  const body = await res.json();
  return Object.fromEntries((body.tokens ?? []).map((t) => [t.token_id, String(t.balance)]));
}

// HBAR left for gas, from the mirror node.
export async function hbarOf(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}?transactions=false`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} reading ${accountId}`);
  return Number((await res.json()).balance?.balance ?? 0) / 1e8;
}

// One-off keeper setup: associate the basket and H10X, and let the vault and the V2 router pull its tokens.
export async function setupKeeper({ sdk, accountId, keyDer, associateTokens = [], components, vaultId, routerV2Id, quoteId, h10xId }) {
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(accountId), sdk.PrivateKey.fromStringDer(keyDer));
  const done = [];
  try {
    if (associateTokens.length) {
      const r = await new sdk.TokenAssociateTransaction()
        .setAccountId(sdk.AccountId.fromString(accountId))
        .setTokenIds(associateTokens.map((t) => sdk.TokenId.fromString(t)))
        .setMaxTransactionFee(sdk.Hbar.fromTinybars(SETUP_MAX_FEE_TINYBARS))
        .execute(client);
      await r.getReceipt(client);
      done.push({ what: "associate", txId: r.transactionId.toString() });
    }
    if (!components) return done;
    const tx = new sdk.AccountAllowanceApproveTransaction().setMaxTransactionFee(sdk.Hbar.fromTinybars(SETUP_MAX_FEE_TINYBARS));
    for (const t of [...new Set([...components, quoteId])]) tx.approveTokenAllowance(sdk.TokenId.fromString(t), sdk.AccountId.fromString(accountId), sdk.AccountId.fromString(vaultId), ALLOWANCE);
    tx.approveTokenAllowance(sdk.TokenId.fromString(h10xId), sdk.AccountId.fromString(accountId), sdk.AccountId.fromString(vaultId), ALLOWANCE);
    tx.approveTokenAllowance(sdk.TokenId.fromString(h10xId), sdk.AccountId.fromString(accountId), sdk.AccountId.fromString(routerV2Id), ALLOWANCE);
    tx.approveTokenAllowance(sdk.TokenId.fromString(quoteId), sdk.AccountId.fromString(accountId), sdk.AccountId.fromString(routerV2Id), ALLOWANCE);
    const r = await tx.execute(client);
    await r.getReceipt(client);
    done.push({ what: "allowances", txId: r.transactionId.toString() });
    return done;
  } finally {
    client.close();
  }
}

export const firstWord = (hex) => (strip(hex).length >= 64 ? big(strip(hex).slice(0, 64)) : null);
export { idOfEvm, addressOf };
