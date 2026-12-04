// x402 on Hedera, exact scheme, v2 wire format (no x402 library: the messages are small and fully specified).
//   Seller: answers 402 with what it wants (PAYMENT-REQUIRED), and on a paid retry (PAYMENT-SIGNATURE) has a
//   facilitator verify and settle the payment, checks the settlement against a consensus node's record, and only
//   then serves the resource (PAYMENT-RESPONSE).
//   Buyer: an agent paying from its own account, after its own checks: who it pays, how much, on which network.
// The transaction is a TransferTransaction from the buyer to payTo whose transaction id names the facilitator's fee
// payer: the buyer signs it, the facilitator adds its signature, pays the fee and submits it.
// Spec: x402-foundation/x402 specs/schemes/exact/scheme_exact_hedera.md and specs/x402-specification-v2.md.

import http from "node:http";

export const X402_VERSION = 2;
export const NETWORK = "hedera:testnet";
export const HBAR_ASSET = "0.0.0";
export const DEFAULT_NODES = ["0.0.3", "0.0.4", "0.0.5"];
const ACCOUNT = /^0\.0\.\d+$/;

export const encodeHeader = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64");
export function decodeHeader(text) {
  try {
    return JSON.parse(Buffer.from(String(text ?? ""), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function requirementsFor({ payTo, amount, feePayer, network = NETWORK, maxTimeoutSeconds = 120 }) {
  return { scheme: "exact", network, amount: String(amount), asset: HBAR_ASSET, payTo, maxTimeoutSeconds, extra: { feePayer } };
}

// The facilitator: GET /supported, POST /verify, POST /settle (the same body for both).
export function facilitatorClient({ url, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
  const base = String(url).replace(/\/$/, "");
  const post = async (path, paymentPayload, paymentRequirements) => {
    const res = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload, paymentRequirements }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // reported below
    }
    if (!body) throw new Error(`facilitator ${path}: HTTP ${res.status} ${text.slice(0, 160)}`);
    return body;
  };
  return {
    url: base,
    async supported() {
      const res = await fetchImpl(`${base}/supported`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`facilitator /supported: HTTP ${res.status}`);
      return res.json();
    },
    verify: (payload, req) => post("/verify", payload, req),
    settle: (payload, req) => post("/settle", payload, req),
  };
}

// The fee payer a facilitator sponsors for the exact scheme on this network (v2).
export function feePayerFrom(supported, network = NETWORK) {
  const kind = (supported?.kinds ?? []).find((k) => k.scheme === "exact" && k.network === network && Number(k.x402Version ?? X402_VERSION) === X402_VERSION);
  const fp = kind?.extra?.feePayer;
  return typeof fp === "string" && ACCOUNT.test(fp) ? fp : null;
}

// The buyer's own checks before it signs anything: the network, the asset, who is paid, how much, who pays the fee.
export function checkOffer(offer, { payer, expectPayTo, maxTinybars, network = NETWORK }) {
  const problems = [];
  if (!offer || offer.scheme !== "exact") problems.push("not the exact scheme");
  if (offer?.network !== network) problems.push(`network ${offer?.network ?? "?"}, not ${network}`);
  if (offer?.asset !== HBAR_ASSET) problems.push(`asset ${offer?.asset ?? "?"}, not HBAR`);
  if (!ACCOUNT.test(String(offer?.payTo ?? ""))) problems.push("no account to pay");
  else if (expectPayTo && offer.payTo !== expectPayTo) problems.push(`asks to pay ${offer.payTo}, not ${expectPayTo}`);
  if (!/^\d+$/.test(String(offer?.amount ?? "")) || BigInt(offer.amount) <= 0n) problems.push("no amount");
  else if (BigInt(offer.amount) > BigInt(maxTinybars)) problems.push(`${offer.amount} tinybars is over the cap of ${maxTinybars}`);
  const fp = offer?.extra?.feePayer;
  if (!ACCOUNT.test(String(fp ?? ""))) problems.push("no fee payer");
  else if (fp === payer || fp === offer?.payTo) problems.push("the fee payer must be the facilitator");
  return { ok: problems.length === 0, problems };
}

// The partially signed payment: HBAR from the buyer to payTo, the fee payer's transaction id, the buyer's signature.
export async function buildPayment({ sdk, payer, keyDer, accepted, resource, nodes = DEFAULT_NODES }) {
  const amount = BigInt(accepted.amount);
  const tx = new sdk.TransferTransaction()
    .addHbarTransfer(sdk.AccountId.fromString(payer), sdk.Hbar.fromTinybars((-amount).toString()))
    .addHbarTransfer(sdk.AccountId.fromString(accepted.payTo), sdk.Hbar.fromTinybars(amount.toString()))
    .setTransactionId(sdk.TransactionId.generate(sdk.AccountId.fromString(accepted.extra.feePayer)))
    .setNodeAccountIds(nodes.map((n) => sdk.AccountId.fromString(n)))
    .freeze();
  await tx.sign(sdk.PrivateKey.fromStringDer(keyDer));
  return {
    x402Version: X402_VERSION,
    resource,
    accepted,
    payload: { transaction: Buffer.from(tx.toBytes()).toString("base64") },
  };
}

// GET a paid resource as an agent: on 402, check the offer, sign, retry once.
export async function payAndFetch(url, { sdk, payer, keyDer, maxTinybars, expectPayTo, fetchImpl = globalThis.fetch, nodes, timeoutMs = 90_000 }) {
  const first = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (first.status !== 402) return { ok: first.ok, status: first.status, body: await first.text(), paid: null };
  const required = decodeHeader(first.headers.get("payment-required")) ?? (await first.json().catch(() => null));
  const offer = (required?.accepts ?? []).find((a) => a.scheme === "exact" && a.network === NETWORK);
  const chk = checkOffer(offer, { payer, expectPayTo, maxTinybars });
  if (!chk.ok) return { ok: false, status: 402, refused: chk.problems, paid: null };
  const payment = await buildPayment({ sdk, payer, keyDer, accepted: offer, resource: required.resource, nodes });
  const res = await fetchImpl(url, { headers: { "payment-signature": encodeHeader(payment) }, signal: AbortSignal.timeout(timeoutMs) });
  const settlement = decodeHeader(res.headers.get("payment-response"));
  const body = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    body,
    paid: settlement?.success ? { txId: settlement.transaction ?? settlement.transactionId ?? null, payer: settlement.payer ?? payer, payTo: offer.payTo, tinybars: offer.amount, network: offer.network } : null,
    error: res.ok ? null : (decodeHeader(res.headers.get("payment-required"))?.error ?? body.slice(0, 160)),
  };
}

// A record's net HBAR movement per account.
export function netTransfers(transfers) {
  const net = new Map();
  for (const t of transfers ?? []) net.set(t.account, (net.get(t.account) ?? 0n) + BigInt(t.tinybars));
  return net;
}

// The seller's side of one paid request. `confirm(txId)` returns a consensus node's record (hederaClient.paymentRecord).
export async function settlePaid({ header, requirements, facilitator, confirm, expectPayer = null }) {
  const payment = decodeHeader(header);
  const a = payment?.accepted;
  const same = a && payment.x402Version === X402_VERSION && ["scheme", "network", "amount", "asset", "payTo"].every((k) => String(a[k]) === String(requirements[k])) && a.extra?.feePayer === requirements.extra.feePayer;
  if (!same || typeof payment?.payload?.transaction !== "string") return { ok: false, error: "the payment does not match the offer" };
  const v = await facilitator.verify(payment, requirements);
  if (!v?.isValid) return { ok: false, error: `not valid: ${v?.invalidReason ?? "no reason given"}` };
  const s = await facilitator.settle(payment, requirements);
  if (!s?.success) return { ok: false, error: `not settled: ${s?.errorReason ?? "no reason given"}` };
  const txId = s.transaction ?? s.transactionId ?? null;
  const payer = s.payer ?? v.payer ?? null;
  const out = { ok: true, settlement: { success: true, transaction: txId, network: s.network ?? requirements.network, payer }, txId, payer };
  if (expectPayer && payer && payer !== expectPayer) return { ...out, ok: false, error: `paid by ${payer}, not ${expectPayer}` };
  // Not the facilitator's word: a consensus node's record must show the exact transfer.
  try {
    const rec = await confirm(txId);
    const net = netTransfers(rec.transfers);
    const problems = [];
    if (rec.status !== "SUCCESS") problems.push(`status ${rec.status}`);
    if (net.get(requirements.payTo) !== BigInt(requirements.amount)) problems.push(`${requirements.payTo} got ${net.get(requirements.payTo) ?? 0n}, not ${requirements.amount}`);
    if (payer && net.get(payer) !== -BigInt(requirements.amount)) problems.push(`${payer} paid ${-(net.get(payer) ?? 0n)}, not ${requirements.amount}`);
    out.confirmed = problems.length ? { problems } : { by: rec.node, at: rec.consensusTimestamp };
    if (problems.length) return { ...out, ok: false, error: problems.join("; ") };
  } catch (e) {
    out.confirmed = { problems: [`no record: ${String(e?.message ?? e).slice(0, 120)}`] };
    return { ...out, ok: false, error: out.confirmed.problems[0] };
  }
  return out;
}

// A tiny local x402 server: routes map a path to { requirements(url) → PaymentRequirements | null, serve(url, paid) → body }.
export async function startServer({ port = 0, host = "127.0.0.1", routes, facilitator, confirm, onPaid = () => {} }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}`);
    const route = routes[url.pathname];
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      if (!route || req.method !== "GET") return send(404, { error: "not found" });
      const rq = await route.requirements(url);
      if (!rq) return send(404, { error: "nothing to sell here" });
      const resource = { url: `${url.origin}${url.pathname}`, description: route.description, mimeType: "application/json" };
      const required = { x402Version: X402_VERSION, resource, accepts: [rq] };
      const header = req.headers["payment-signature"];
      if (!header) return send(402, { ...required, error: "payment required" }, { "payment-required": encodeHeader({ ...required, error: "payment required" }) });
      const r = await settlePaid({ header, requirements: rq, facilitator, confirm, expectPayer: route.payer?.(url) ?? null });
      onPaid({ url, requirements: rq, result: r });
      if (!r.ok) return send(402, { ...required, error: r.error }, { "payment-required": encodeHeader({ ...required, error: r.error }) });
      return send(200, await route.serve(url, r), { "payment-response": encodeHeader(r.settlement) });
    } catch (e) {
      return send(500, { error: String(e?.message ?? e).slice(0, 200) });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const { port: bound } = server.address();
  return { url: `http://${host}:${bound}`, close: () => new Promise((r) => server.close(() => r())) };
}
