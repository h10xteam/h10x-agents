// The agent wallet: a wallet with no screen that holds a WORKER's own account key and connects to the Agent Accounts
// console by WalletConnect. With it a worker can be the owner of mandates: it hires other agents and pays them
// from what it has earned. Its policy is the company rule:
//
//   a worker can never give another agent more leash than half of what it has earned itself.
//
// Decisions per request:
//   auto    inside the policy: signed by the agent itself, no human needed
//   ask     not a mandate or an allowance (e.g. the console's sign-in text): shown in full, a human types "sign"
//   refuse  over the leash, another network, another contract, another owner, a payment it does not understand
//
// Pure functions here (tested); the WalletConnect and signing glue is in agents/tools/wallet.mjs.

import { LEVELS, autonomy } from "../../docs/lib/reputation.js";

export const CHAIN_ID = 296;
export const DIAMOND = "0x87f8524bd449b51833fea86fbd65f2167767d7ff"; // Agent Accounts on testnet
export const DIAMOND_ID = "0.0.11426068";
export const HBAR = "0x0000000000000000000000000000000000000000";
export const SUB_FRACTION = 0.5;
export const CONSOLE_HOST = "agent-accounts.hedera.com";

const lower = (v) => String(v ?? "").toLowerCase();

// What a worker may hand out: half of its own earned per-payment and daily limits, HBAR only. The allowance it may
// grant (owner-wide, shared by all its mandates) is at most its own earned daily limit.
export function companyCap(scores) {
  const a = autonomy(scores);
  return {
    level: a.name,
    maxPerTx: BigInt(Math.floor(a.maxPerTx * SUB_FRACTION)),
    dailyCap: BigInt(Math.floor(a.dailyCap * SUB_FRACTION)),
    allowance: BigInt(a.dailyCap),
  };
}

// The manager's budget at Agent Accounts: the HBAR allowance its hires draw from, owner-wide. It is kept at what the
// manager has earned for its hires (half of its own daily limit, cap.dailyCap): refilled when under half of that,
// cut at once when over it. Each approval costs the manager a fee (about 1 HBAR on testnet), so refills are limited
// per day; a cut is never held back.
// With the budget's expiry on, a refill also needs a round the manager passed: the budget is re-earned, not topped up.
export function budgetPlan({ remaining, cap, refillsToday = 0, maxRefills = 3, passed = true }) {
  const target = BigInt(cap.dailyCap);
  const left = BigInt(remaining);
  if (left > target) return { action: "cut", target };
  if (left * 2n < target) {
    if (!passed) return { action: "keep", target, why: "no refill in a round it did not pass" };
    if (refillsToday >= maxRefills) return { action: "keep", target, why: `already refilled ${refillsToday} time(s) today` };
    return { action: "refill", target };
  }
  return { action: "keep", target };
}

// The budget closes by itself. Each budget carries a scheduled approval of 0 HBAR that the network runs at its expiry
// time (HIP-423, wait for expiry). Only a round the manager passes moves that time forward: when less than
// renewUnderHours are left, a new one is scheduled `hours` ahead and the old one deleted. So the budget is never older
// than `hours` since the manager last earned it, and if H10X stops, the network still closes it.
// pending: the last expiry on the board, { scheduleId, expiresAt (ms) }.
export function expiryPlan({ now, pending, passed, budget, hours = 6, renewUnderHours = 3 }) {
  const live = pending && pending.expiresAt > now ? pending : null;
  const inHours = live ? Math.round(((live.expiresAt - now) / 3_600_000) * 10) / 10 : null;
  if (BigInt(budget) <= 0n) return { action: "keep", live, why: "no budget left to close" };
  // Every budget carries a deadline. A budget left without one (its schedule could not be created, say) gets one even
  // in a round the manager did not pass: that is not a renewal, and closing sooner is the safe side.
  if (!passed && !live) return { action: "schedule", expiresAt: now + hours * 3_600_000, replaces: null, why: "a budget without a deadline gets one" };
  if (!passed) return { action: "keep", live, why: `not renewed in a round it did not pass: it closes in ${inHours} h` };
  if (live && live.expiresAt - now > renewUnderHours * 3_600_000) return { action: "keep", live, why: `it closes on its own in ${inHours} h` };
  return { action: live ? "renew" : "schedule", expiresAt: now + hours * 3_600_000, replaces: live?.scheduleId ?? null };
}

// The last expiry scheduled for a manager's budget, from its company records on the board.
export function lastExpiry(company = []) {
  const e = [...company].reverse().find((c) => c.action === "expiry" && c.scheduleId && c.expiresAt);
  return e ? { scheduleId: e.scheduleId, expiresAt: Number(String(e.expiresAt).split(".")[0]) * 1000 } : null;
}

// The approval the budget step signs, in the summary shape the agent wallet decides on.
export const budgetApproval = (owner, tinybars) => ({
  type: "AccountAllowanceApproveTransaction",
  hbarApprovals: [{ owner, spender: DIAMOND_ID, tinybars: String(tinybars) }],
  payer: owner,
});

export const consoleOrigin = (url) => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === CONSOLE_HOST || host.endsWith(`.${CONSOLE_HOST}`);
  } catch {
    return false;
  }
};

function chainOk(chainId) {
  if (chainId === undefined || chainId === null) return false;
  try {
    return BigInt(chainId) === BigInt(CHAIN_ID);
  } catch {
    return false;
  }
}

export function parseTypedData(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!data || typeof data !== "object" || !data.types || !data.message || typeof data.primaryType !== "string") {
    throw new Error("Not EIP-712 typed data");
  }
  return { domain: data.domain ?? {}, types: data.types, primaryType: data.primaryType, message: data.message };
}

// Types reachable from the primary type (what is signed), and the domain fields in their declared order.
export function signingParts(td) {
  const structs = {};
  const queue = [td.primaryType];
  while (queue.length) {
    const name = queue.shift();
    if (structs[name] || !Array.isArray(td.types[name])) continue;
    structs[name] = td.types[name].map((f) => ({ name: f.name, type: f.type }));
    for (const f of structs[name]) {
      const base = f.type.replace(/(\[\d*\])+$/, "");
      if (base !== "EIP712Domain" && Array.isArray(td.types[base]) && !structs[base]) queue.push(base);
    }
  }
  const order = ["name", "version", "chainId", "verifyingContract", "salt"];
  const kinds = { name: "string", version: "string", chainId: "uint256", verifyingContract: "address", salt: "bytes32" };
  const domainFields = Array.isArray(td.types.EIP712Domain)
    ? td.types.EIP712Domain.map((f) => ({ name: f.name, type: f.type }))
    : order.filter((k) => td.domain[k] !== undefined && td.domain[k] !== null).map((k) => ({ name: k, type: kinds[k] }));
  return { structs, domainFields };
}

const isMandateConfig = (m) => m && Array.isArray(m.assetPolicies) && m.agentPubKey !== undefined;

export function decideTypedData(raw, { address, cap }) {
  let td;
  try {
    td = parseTypedData(raw);
  } catch (e) {
    return { verdict: "refuse", reasons: [e.message] };
  }
  if (!chainOk(td.domain.chainId)) return { verdict: "refuse", reasons: [`chain ${td.domain.chainId}, not Hedera testnet (296)`], td };
  if (td.domain.verifyingContract !== undefined && td.domain.verifyingContract !== null && lower(td.domain.verifyingContract) !== DIAMOND) {
    return { verdict: "refuse", reasons: [`contract ${td.domain.verifyingContract} is not Agent Accounts`], td };
  }
  const m = td.message;
  if (!isMandateConfig(m)) return { verdict: "ask", reasons: [`${td.primaryType}: not a mandate`], td };

  const reasons = [];
  if (m.ownerEvmAddress !== undefined && lower(m.ownerEvmAddress) !== lower(address)) reasons.push(`owner ${m.ownerEvmAddress} is not this wallet`);
  if (!m.assetPolicies.length) reasons.push("no limits at all");
  for (const p of m.assetPolicies) {
    if (lower(p.asset) !== HBAR) {
      reasons.push(`asset ${p.asset}: only HBAR can be handed out`);
      continue;
    }
    let perTx;
    let daily;
    try {
      perTx = BigInt(p.maxPerTx);
      daily = BigInt(p.dailyCap);
    } catch {
      reasons.push("limits are not numbers");
      continue;
    }
    if (perTx > cap.maxPerTx) reasons.push(`maxPerTx ${perTx} is over the leash (${cap.maxPerTx})`);
    if (daily > cap.dailyCap) reasons.push(`dailyCap ${daily} is over the leash (${cap.dailyCap})`);
  }
  return reasons.length ? { verdict: "refuse", reasons, td } : { verdict: "auto", reasons: ["mandate inside the leash"], td };
}

// A Hedera transaction already decoded into a summary (see wallet.mjs): only an HBAR allowance from this account to
// Agent Accounts, up to the cap, is signed by itself.
export function decideHederaTx(s, { accountId, cap }) {
  if (s.type !== "AccountAllowanceApproveTransaction") return { verdict: "ask", reasons: [`${s.type}: not an allowance`] };
  const reasons = [];
  if (s.tokenApprovals || s.nftApprovals) reasons.push("token or NFT allowances are not handed out");
  if (!s.hbarApprovals.length) reasons.push("no HBAR allowance in it");
  for (const a of s.hbarApprovals) {
    if (a.owner !== accountId) reasons.push(`owner ${a.owner} is not this wallet`);
    if (a.spender !== DIAMOND_ID) reasons.push(`spender ${a.spender} is not Agent Accounts (${DIAMOND_ID})`);
    if (BigInt(a.tinybars) > cap.allowance) reasons.push(`allowance ${a.tinybars} is over what it has earned per day (${cap.allowance})`);
  }
  if (s.payer && s.payer !== accountId) reasons.push(`paid by ${s.payer}, not by this wallet`);
  return reasons.length ? { verdict: "refuse", reasons } : { verdict: "auto", reasons: ["allowance inside what it has earned"] };
}

// personal_sign: [message, address] (MetaMask order) or [address, message]
export function parsePersonalSign(params, address) {
  const [a, b] = Array.isArray(params) ? params : [];
  const isAddr = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
  const [msg, who] = isAddr(a) && !isAddr(b) ? [b, a] : [a, b];
  if (lower(who) !== lower(address)) throw new Error("personal_sign for another address");
  if (typeof msg !== "string") throw new Error("personal_sign without a message");
  const bytes = /^0x([0-9a-fA-F]{2})*$/.test(msg) ? Buffer.from(msg.slice(2), "hex") : Buffer.from(msg, "utf8");
  return { bytes, text: bytes.toString("utf8").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "·").slice(0, 1500) };
}

export { LEVELS };
