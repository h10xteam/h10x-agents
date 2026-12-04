// Hedera Agent Accounts from a plain program, through the plugin's two MCP servers:
//   payments (remote): mandates, limits, build_intent, execute_transaction
//   signer   (local):  signs the EIP-712 intent with the agent key, which never leaves that process
// Before anything is signed, the intent the server built is checked field by field against what was asked.

import { connect, httpTransport, resultData, stdioTransport } from "./mcp.mjs";
import { assertTestnet, credentialServer, findPlugin, paymentsServer, signerEnv } from "./plugin.mjs";

export const HBAR = "0x0000000000000000000000000000000000000000";
export const CHAIN_ID = 296; // Hedera testnet
export const PAYMENT_ROUTER = "0x87f8524bd449b51833fea86fbd65f2167767d7ff"; // Agent Accounts Diamond, testnet 0.0.11426068
export const INTENT_FIELDS = ["mandateId", "asset", "source", "destination", "value", "intentNonce", "validBefore"];
export const MAX_VALIDITY_SECONDS = 24 * 3600;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

export function longZero(accountId) {
  const m = /^0\.0\.(\d+)$/.exec(String(accountId));
  if (!m) throw new Error(`Not a Hedera account id: ${accountId}`);
  return "0x" + BigInt(m[1]).toString(16).padStart(40, "0");
}

export function parseHbar(text) {
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(String(text).trim());
  if (!m) throw new Error(`Not an HBAR amount (up to 8 decimals): ${text}`);
  return BigInt(m[1]) * 100_000_000n + BigInt((m[2] ?? "").padEnd(8, "0") || "0");
}

export function formatHbar(tinybars) {
  const t = BigInt(tinybars);
  const frac = (t % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return `${t / 100_000_000n}${frac ? "." + frac : ""} HBAR`;
}

// The signer names keys by their compressed public key; mandates carry the uncompressed one.
export function compressKey(pub) {
  const h = String(pub).replace(/^0x/, "").toLowerCase();
  if (/^0[23][0-9a-f]{64}$/.test(h)) return "0x" + h;
  if (/^04[0-9a-f]{128}$/.test(h)) return "0x" + (parseInt(h.at(-1), 16) % 2 ? "03" : "02") + h.slice(2, 66);
  throw new Error("Not a secp256k1 public key");
}

const lower = (v) => String(v ?? "").toLowerCase();

function find(value, test) {
  const queue = [value];
  while (queue.length) {
    const v = queue.shift();
    if (test(v)) return v;
    if (Array.isArray(v)) queue.push(...v);
    else if (v && typeof v === "object") queue.push(...Object.values(v));
  }
  return undefined;
}

export const findTypedData = (data) =>
  find(data, (v) => v && typeof v === "object" && !Array.isArray(v) && v.domain && v.types && v.message);
export const findSignature = (data) => find(data, (v) => typeof v === "string" && SIGNATURE.test(v));
export const addressesIn = (data) => {
  const out = new Set();
  find(data, (v) => {
    if (typeof v === "string" && ADDRESS.test(v)) out.add(lower(v));
    return false;
  });
  return [...out];
};

export function primaryTypeOf(typed) {
  if (typed.primaryType) return typed.primaryType;
  const names = Object.keys(typed.types).filter((t) => t !== "EIP712Domain");
  const used = new Set(names.flatMap((n) => typed.types[n].map((f) => f.type.replace(/\[\d*\]$/, ""))));
  const roots = names.filter((n) => !used.has(n));
  return roots.length === 1 ? roots[0] : undefined;
}

// The types to hand to the signer: without EIP712Domain (ethers v6 takes the domain apart).
export function signingTypes(typed) {
  const { EIP712Domain, ...rest } = typed.types;
  return rest;
}

// UUID mandate ids may travel on-chain as bytes32; accept the id itself or a bytes32 that carries it.
export function sameMandate(onChain, uuid) {
  const a = lower(onChain).replace(/^0x/, "");
  const b = lower(uuid).replace(/-/g, "");
  return lower(onChain) === lower(uuid) || (/^[0-9a-f]{64}$/.test(a) && a.includes(b));
}

// Everything that must hold before the agent signs. Returns a list of problems (empty = sign).
export function checkIntent(typed, expect, nowSeconds = Math.floor(Date.now() / 1000)) {
  const problems = [];
  const d = typed?.domain ?? {};
  const m = typed?.message ?? {};
  if (Number(d.chainId) !== CHAIN_ID) problems.push(`chainId is ${d.chainId}, expected ${CHAIN_ID}`);
  if (lower(d.verifyingContract) !== PAYMENT_ROUTER) problems.push(`verifyingContract is ${d.verifyingContract}`);
  const primary = primaryTypeOf(typed ?? {});
  const fields = (typed?.types?.[primary] ?? []).map((f) => f.name).sort();
  if (fields.join() !== [...INTENT_FIELDS].sort().join()) problems.push(`intent fields are [${fields}]`);
  if (!sameMandate(m.mandateId, expect.mandateId)) problems.push(`mandateId ${m.mandateId} is not ${expect.mandateId}`);
  if (lower(m.asset) !== lower(expect.asset)) problems.push(`asset ${m.asset}`);
  if (!expect.sources.map(lower).includes(lower(m.source))) problems.push(`source ${m.source}`);
  if (lower(m.destination) !== lower(expect.destination)) problems.push(`destination ${m.destination}`);
  try {
    if (BigInt(m.value) !== BigInt(expect.value)) problems.push(`value ${m.value}, expected ${expect.value}`);
    if (BigInt(m.intentNonce) !== BigInt(expect.intentNonce)) problems.push(`intentNonce ${m.intentNonce}`);
    const vb = BigInt(m.validBefore);
    if (vb <= BigInt(nowSeconds) || vb > BigInt(nowSeconds + MAX_VALIDITY_SECONDS)) problems.push(`validBefore ${m.validBefore}`);
  } catch {
    problems.push("value, intentNonce or validBefore is not a number");
  }
  return problems;
}

// Reads before signing are safe to repeat, so they fail fast; sending a signed payment gets a long wait and is never
// repeated (a lost reply is reconciled by its intent nonce instead).
export const READ_TIMEOUT_MS = 12_000;
export const EXECUTE_TIMEOUT_MS = 45_000;

export const callLine = (c) =>
  `  · ${c.label}${c.detail ? ` (${c.detail})` : ""} ${(c.ms / 1000).toFixed(1)} s${c.ok ? "" : c.timedOut ? ` ✗ timed out, ${c.phase}` : " ✗"}`;

export async function openAgentAccounts({ plugin, fetchImpl, allowAnyHost = false, log = null } = {}) {
  plugin = plugin ?? findPlugin();
  const ps = paymentsServer(plugin);
  if (!allowAnyHost) assertTestnet(ps.url);
  const cs = credentialServer(plugin);
  const onCall = log ? (c) => log(callLine(c)) : null;
  const payments = await connect(httpTransport(ps.url, { ...(fetchImpl ? { fetchImpl } : {}), onCall }));
  let signer;
  try {
    signer = await connect(stdioTransport({ command: cs.command, args: cs.args, env: signerEnv(cs) }));
  } catch (e) {
    await payments.close();
    throw e;
  }
  const call = async (client, name, args, opts) => resultData(await client.callTool(name, args, opts));
  const read = (detail) => ({ timeoutMs: READ_TIMEOUT_MS, detail });
  return {
    plugin,
    async agentKeys() {
      const d = await call(signer, "list-agent-keys", {});
      const list = Array.isArray(d) ? d : (d?.keys ?? []);
      return list.filter((k) => k && typeof k.did === "string").map((k) => ({ did: k.did, label: k.label ?? "" }));
    },
    async contexts(dids) {
      const d = await call(payments, "resolve_agent_context", { agent_pub_keys: dids, state: true }, read(`${dids.length} key${dids.length === 1 ? "" : "s"}`));
      return d?.contexts ?? [];
    },
    resolveAddresses: (accounts) => call(payments, "resolve_address", { accounts }, read(null)),
    buildIntent: (args) => call(payments, "build_intent", args, read(null)),
    async sign(did, typed) {
      const d = await call(signer, "sign-eip712-payload", {
        did,
        domain: typed.domain,
        types: signingTypes(typed),
        message: typed.message,
      });
      const sig = findSignature(d);
      if (!sig) throw new Error("The signer returned no signature");
      return sig;
    },
    execute: (intent, agentSig) => call(payments, "execute_transaction", { intent, agentSig }, { timeoutMs: EXECUTE_TIMEOUT_MS }),
    // A new agent key in the local signer (only its public key ever comes out)
    createAgentKey: (label) => call(signer, "create-agent-did", { label }),
    async close() {
      await Promise.allSettled([payments.close(), signer.close()]);
    },
  };
}

export function mandateFor(contexts, wanted) {
  const w = lower(wanted);
  const hits = contexts.filter((c) => lower(c.agentMandateId) === w || lower(c.nickname) === w);
  if (hits.length !== 1) {
    const names = contexts.map((c) => c.nickname || c.agentMandateId).join(", ");
    throw new Error(hits.length ? `"${wanted}" matches ${hits.length} mandates` : `No mandate "${wanted}". Available: ${names}`);
  }
  return hits[0];
}

// Destination must be on the mandate's allowlist; accepts the account id or its EVM address.
export function allowlisted(mandate, to) {
  const t = lower(to);
  const hit = (mandate.allowlist ?? []).find((a) => lower(a.accountId) === t || lower(a.evmAddress) === t);
  if (!hit) throw new Error(`${to} is not on the allowlist of ${mandate.nickname}`);
  return hit;
}
