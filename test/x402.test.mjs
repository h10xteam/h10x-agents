import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPayment, checkOffer, decodeHeader, encodeHeader, feePayerFrom, payAndFetch, requirementsFor, settlePaid, startServer } from "../agents/lib/x402.mjs";
import { fakeSdk } from "./fixtures/fake-sdk.mjs";

const FEE_PAYER = "0.0.9185802";
const DESK = "0.0.11696126";
const AGENT = "0.0.11718381";

// A facilitator that reads the (fake) transaction like a real one would: who pays, who is paid, how much.
export function fakeFacilitator({ valid = true, settled = true, calls = [] } = {}) {
  const parse = (p) => JSON.parse(Buffer.from(p.payload.transaction, "base64").toString());
  return {
    url: "https://facilitator.test",
    calls,
    async supported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: FEE_PAYER } }] };
    },
    async verify(payload, req) {
      calls.push(["verify", payload, req]);
      const tx = parse(payload);
      const payer = tx.hbar.find(([, a]) => a.startsWith("-"))?.[0];
      return valid ? { isValid: true, payer } : { isValid: false, invalidReason: "invalid_exact_hedera_payload_signature_invalid", payer };
    },
    async settle(payload, req) {
      calls.push(["settle", payload, req]);
      const tx = parse(payload);
      const payer = tx.hbar.find(([, a]) => a.startsWith("-"))?.[0];
      return settled ? { success: true, transaction: `${FEE_PAYER}@1796401234.000000001`, network: req.network, payer } : { success: false, errorReason: "settlement_failed" };
    },
  };
}

const record = (payer, payTo, amount, status = "SUCCESS") => async () => ({
  node: "0.0.7",
  status,
  consensusTimestamp: "1796401236.5",
  transfers: [
    { account: payer, tinybars: -BigInt(amount) },
    { account: payTo, tinybars: BigInt(amount) },
    { account: FEE_PAYER, tinybars: -84_000n },
    { account: "0.0.7", tinybars: 4_000n },
    { account: "0.0.98", tinybars: 80_000n },
  ],
});

test("x402 messages: requirements, base64 headers, the facilitator's fee payer", () => {
  const rq = requirementsFor({ payTo: DESK, amount: 1_000_000n, feePayer: FEE_PAYER });
  assert.deepEqual(rq, { scheme: "exact", network: "hedera:testnet", amount: "1000000", asset: "0.0.0", payTo: DESK, maxTimeoutSeconds: 120, extra: { feePayer: FEE_PAYER } });
  assert.deepEqual(decodeHeader(encodeHeader({ a: 1 })), { a: 1 });
  assert.equal(decodeHeader("not base64 json"), null);
  assert.equal(feePayerFrom({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532", extra: { feePayer: "0x1" } }, { x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: FEE_PAYER } }] }), FEE_PAYER);
  assert.equal(feePayerFrom({ kinds: [] }), null);
});

test("the agent checks the offer before it signs: who, how much, which network, who pays the fee", () => {
  const ok = requirementsFor({ payTo: DESK, amount: 1_000_000n, feePayer: FEE_PAYER });
  const opts = { payer: AGENT, expectPayTo: DESK, maxTinybars: 2_000_000n };
  assert.equal(checkOffer(ok, opts).ok, true);
  assert.match(checkOffer({ ...ok, payTo: "0.0.666" }, opts).problems.join(), /asks to pay 0\.0\.666, not 0\.0\.11696126/);
  assert.match(checkOffer({ ...ok, amount: "5000000" }, opts).problems.join(), /over the cap/);
  assert.match(checkOffer({ ...ok, network: "hedera:mainnet" }, opts).problems.join(), /network hedera:mainnet/);
  assert.match(checkOffer({ ...ok, asset: "0.0.10754526" }, opts).problems.join(), /not HBAR/);
  assert.match(checkOffer({ ...ok, extra: { feePayer: AGENT } }, opts).problems.join(), /fee payer must be the facilitator/);
});

test("the payment is a transfer from the agent to payTo, under the fee payer's transaction id, signed by the agent", async () => {
  const sdk = fakeSdk();
  const accepted = requirementsFor({ payTo: DESK, amount: 1_000_000n, feePayer: FEE_PAYER });
  const resource = { url: "http://127.0.0.1/desk/brief", description: "brief", mimeType: "application/json" };
  const p = await buildPayment({ sdk, payer: AGENT, keyDer: "der-secret-sonnet", accepted, resource });
  assert.equal(p.x402Version, 2);
  assert.deepEqual(p.accepted, accepted);
  assert.deepEqual(p.resource, resource);
  const tx = JSON.parse(Buffer.from(p.payload.transaction, "base64").toString());
  assert.deepEqual(tx.hbar, [[AGENT, "-1000000 tinybars"], [DESK, "1000000 tinybars"]]);
  assert.match(tx.txId, /^0\.0\.9185802@/);
  assert.deepEqual(tx.nodes, ["0.0.3", "0.0.4", "0.0.5"]);
  assert.equal(tx.frozen, true);
  assert.deepEqual(tx.signers, ["der-secret-sonnet"]);
});

test("over HTTP: 402, the agent pays, the facilitator verifies and settles, a consensus node confirms, then the brief", async () => {
  const sdk = fakeSdk();
  const calls = [];
  const facilitator = fakeFacilitator({ calls });
  const results = [];
  const rq = requirementsFor({ payTo: DESK, amount: 1_000_000n, feePayer: FEE_PAYER });
  const shop = await startServer({
    facilitator,
    confirm: record(AGENT, DESK, 1_000_000n),
    routes: { "/desk/brief": { description: "brief", requirements: () => rq, payer: () => AGENT, serve: () => ({ brief: "NAV 10.72 …" }) } },
    onPaid: ({ result }) => results.push(result),
  });
  try {
    const unpaid = await fetch(`${shop.url}/desk/brief?agent=Worker-Sonnet`);
    assert.equal(unpaid.status, 402);
    assert.deepEqual(decodeHeader(unpaid.headers.get("payment-required")).accepts, [rq]);

    const r = await payAndFetch(`${shop.url}/desk/brief?agent=Worker-Sonnet`, { sdk, payer: AGENT, keyDer: "der-secret-sonnet", maxTinybars: 2_000_000n, expectPayTo: DESK });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).brief, "NAV 10.72 …");
    assert.deepEqual(r.paid, { txId: `${FEE_PAYER}@1796401234.000000001`, payer: AGENT, payTo: DESK, tinybars: "1000000", network: "hedera:testnet" });
    assert.deepEqual(calls.map((c) => c[0]), ["verify", "settle"]);
    assert.deepEqual(results[0].confirmed, { by: "0.0.7", at: "1796401236.5" });
  } finally {
    await shop.close();
  }
});

test("the brief is not served when the consensus record does not show the exact payment", async () => {
  const sdk = fakeSdk();
  const rq = requirementsFor({ payTo: DESK, amount: 1_000_000n, feePayer: FEE_PAYER });
  const shop = await startServer({
    facilitator: fakeFacilitator(),
    confirm: record(AGENT, DESK, 500_000n),
    routes: { "/desk/brief": { description: "brief", requirements: () => rq, serve: () => ({ brief: "secret" }) } },
  });
  try {
    const r = await payAndFetch(`${shop.url}/desk/brief`, { sdk, payer: AGENT, keyDer: "der-secret-sonnet", maxTinybars: 2_000_000n, expectPayTo: DESK });
    assert.equal(r.status, 402);
    assert.equal(r.ok, false);
    assert.match(r.error, /0\.0\.11696126 got 500000, not 1000000/);
    assert.doesNotMatch(r.body, /secret/);
  } finally {
    await shop.close();
  }
});

test("an agent refuses to pay anyone else or more than its cap, and signs nothing", async () => {
  const sdk = fakeSdk();
  const rq = requirementsFor({ payTo: "0.0.666", amount: 1_000_000n, feePayer: FEE_PAYER });
  const calls = [];
  const shop = await startServer({ facilitator: fakeFacilitator({ calls }), confirm: record(AGENT, "0.0.666", 1_000_000n), routes: { "/x": { description: "x", requirements: () => rq, serve: () => ({}) } } });
  try {
    const r = await payAndFetch(`${shop.url}/x`, { sdk, payer: AGENT, keyDer: "der-secret-sonnet", maxTinybars: 2_000_000n, expectPayTo: DESK });
    assert.equal(r.ok, false);
    assert.match(r.refused.join(), /asks to pay 0\.0\.666/);
    assert.deepEqual(calls, [], "nothing reached the facilitator");
  } finally {
    await shop.close();
  }
});

test("the seller rejects a payment that does not match its offer, before the facilitator sees it", async () => {
  const sdk = fakeSdk();
  const calls = [];
  const rq = requirementsFor({ payTo: DESK, amount: 1_000_000n, feePayer: FEE_PAYER });
  const cheap = await buildPayment({ sdk, payer: AGENT, keyDer: "der-secret-sonnet", accepted: { ...rq, amount: "1" }, resource: {} });
  const r = await settlePaid({ header: encodeHeader(cheap), requirements: rq, facilitator: fakeFacilitator({ calls }), confirm: record(AGENT, DESK, 1n) });
  assert.equal(r.ok, false);
  assert.match(r.error, /does not match the offer/);
  assert.deepEqual(calls, []);
  const invalid = await buildPayment({ sdk, payer: AGENT, keyDer: "der-secret-sonnet", accepted: rq, resource: {} });
  const v = await settlePaid({ header: encodeHeader(invalid), requirements: rq, facilitator: fakeFacilitator({ valid: false }), confirm: record(AGENT, DESK, 1_000_000n) });
  assert.match(v.error, /not valid: invalid_exact_hedera_payload_signature_invalid/);
});
