import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkIntent,
  compressKey,
  formatHbar,
  longZero,
  parseHbar,
  primaryTypeOf,
  sameMandate,
  signingTypes,
} from "../agents/lib/agent-accounts.mjs";
import { openAgentAccounts } from "../agents/lib/agent-accounts.mjs";
import { parseArgs, pay } from "../agents/tools/pay.mjs";
import { DEST, MANDATE, ROUTER, SOURCE_EVM, fakePayments } from "./fixtures/fake-payments.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SIGNER = path.join(here, "fixtures", "fake-signer.mjs");

function setup(t, opts) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "h10x-sign-")), "sign.log");
  return fakePayments(opts).then(({ server, seen, url }) => {
    t.after(() => server.close());
    const plugin = {
      name: "hedera-agent-accounts",
      version: "test",
      root: "/x",
      servers: {
        "hedera-payments": { type: "http", url },
        "agent-credential": { type: "stdio", command: process.execPath, args: [FAKE_SIGNER], env: { FAKE_SIGN_LOG: log } },
      },
    };
    const signed = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
    return { seen, signed, open: () => openAgentAccounts({ plugin, allowAnyHost: true }) };
  });
}

test("amounts, addresses and keys", () => {
  assert.equal(parseHbar("0.1"), 10_000_000n);
  assert.equal(parseHbar("2"), 200_000_000n);
  assert.equal(parseHbar("0.00000001"), 1n);
  assert.throws(() => parseHbar("0.000000001"));
  assert.throws(() => parseHbar("-1"));
  assert.equal(formatHbar(10_000_000n), "0.1 HBAR");
  assert.equal(formatHbar("500000000"), "5 HBAR");
  assert.equal(longZero("0.0.11427919"), "0x0000000000000000000000000000000000ae604f");
  assert.equal(compressKey("0x04" + "cd".repeat(32) + "ef".repeat(31) + "e1"), "0x03" + "cd".repeat(32));
  assert.equal(compressKey("0x02" + "CD".repeat(32)), "0x02" + "cd".repeat(32));
  assert.ok(sameMandate("0x" + MANDATE.replace(/-/g, "") + "0".repeat(32), MANDATE));
  assert.ok(sameMandate(MANDATE, MANDATE));
  assert.ok(!sameMandate("0x" + "1".repeat(64), MANDATE));
  assert.deepEqual(parseArgs(["--mandate", "Burnbytes-W", "--to", "0.0.1", "--hbar", "0.1"]), { mandate: "Burnbytes-W", to: "0.0.1", tinybars: 10_000_000n });
  assert.throws(() => parseArgs(["--mandate", "x", "--to", "y", "--hbar", "1", "--tinybars", "1"]));
  assert.throws(() => parseArgs(["--yes"]));
});

test("checkIntent accepts the exact intent and names every difference", () => {
  const now = 1_000_000;
  const typed = {
    domain: { chainId: 296, verifyingContract: ROUTER },
    types: {
      EIP712Domain: [{ name: "chainId", type: "uint256" }],
      Intent: ["mandateId", "asset", "source", "destination", "value", "intentNonce", "validBefore"].map((name) => ({ name, type: "uint256" })),
    },
    message: { mandateId: MANDATE, asset: "0x" + "0".repeat(40), source: SOURCE_EVM, destination: DEST.evmAddress, value: "10000000", intentNonce: "3", validBefore: String(now + 300) },
  };
  const expect = { mandateId: MANDATE, asset: "0x" + "0".repeat(40), sources: [SOURCE_EVM.toUpperCase().replace("0X", "0x")], destination: DEST.evmAddress, value: 10_000_000n, intentNonce: "3" };
  assert.equal(primaryTypeOf(typed), "Intent");
  assert.deepEqual(Object.keys(signingTypes(typed)), ["Intent"]);
  assert.deepEqual(checkIntent(typed, expect, now), []);
  const bad = structuredClone(typed);
  bad.domain.chainId = 295;
  bad.domain.verifyingContract = "0x" + "9".repeat(40);
  bad.message.destination = "0x" + "8".repeat(40);
  bad.message.value = "10000001";
  bad.message.validBefore = String(now + 999_999);
  bad.types.Intent.push({ name: "extra", type: "uint256" });
  const problems = checkIntent(bad, expect, now);
  for (const word of ["chainId", "verifyingContract", "destination", "value", "validBefore", "fields"]) {
    assert.ok(problems.some((p) => p.includes(word)), `${word} not reported: ${problems}`);
  }
});

test("pay: plan, confirmation, signature without EIP712Domain, execution and the new spend", async (t) => {
  const { seen, signed, open } = await setup(t);
  const lines = [];
  const r = await pay({ mandate: "burnbytes-w", to: "0.0.11542623", tinybars: 10_000_000n, open, confirm: async () => "pay", out: (l) => lines.push(l) });
  const text = lines.join("\n");
  assert.equal(r.ok, true, text);
  assert.match(text, /amount       0.1 HBAR/);
  assert.match(text, /intent nonce 3/);
  assert.match(text, /0x(77){32}/, "the transaction hash must be shown");
  assert.match(text, /0.1 HBAR spent, 4.9 HBAR still spendable/);
  const s = signed();
  assert.equal(s.length, 1);
  assert.equal(s[0].did, "0x02" + "cd".repeat(32));
  const exec = seen.find((x) => x.tool === "execute_transaction");
  assert.deepEqual(Object.keys(exec.args.intent).sort(), ["asset", "destination", "intentNonce", "mandateId", "source", "validBefore", "value"]);
  assert.equal(exec.args.agentSig, "0x" + "11".repeat(65));
  const built = seen.find((x) => x.tool === "build_intent");
  assert.deepEqual(built.args, { agent_mandate_id: MANDATE, destination: DEST.evmAddress, asset: "0x" + "0".repeat(40), value: "10000000", intent_nonce: "3" });
});

test("pay refuses before signing: tampered intent, wrong contract, cancel, limits, allowlist", async (t) => {
  const cases = [
    [{ tamper: { destination: "0x" + "8".repeat(40) } }, {}, /does not match/],
    [{ tamper: { value: "99" } }, {}, /does not match/],
    [{ router: "0x" + "9".repeat(40) }, {}, /verifyingContract/],
    [{}, { confirm: async () => "yes" }, /Cancelled/],
  ];
  for (const [opts, extra, expected] of cases) {
    const { seen, signed, open } = await setup(t, opts);
    const lines = [];
    const r = await pay({ mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, open, confirm: async () => "pay", out: (l) => lines.push(l), ...extra });
    assert.equal(r.ok, false);
    assert.match(lines.join("\n"), expected);
    assert.equal(signed().length, 0, "nothing may be signed");
    assert.ok(!seen.some((x) => x.tool === "execute_transaction"));
  }
  const { signed, open } = await setup(t);
  const base = { mandate: "Burnbytes-W", to: DEST.accountId, open, confirm: async () => "pay", out: () => {} };
  await assert.rejects(pay({ ...base, tinybars: 300_000_000n }), /per-payment limit of 2 HBAR/);
  await assert.rejects(pay({ ...base, to: "0.0.999" }), /not on the allowlist/);
  await assert.rejects(pay({ ...base, mandate: "Nope" }), /No mandate "Nope". Available: Burnbytes-W/);
  await assert.rejects(pay({ ...base, tinybars: 0n }), /above zero/);
  assert.equal(signed().length, 0);
});

test("autopay: no question, same checks, and never above its own limit", async (t) => {
  const { signed, open } = await setup(t);
  const lines = [];
  const asked = [];
  const r = await pay({ mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, open, auto: { maxTinybars: 20_000_000n }, confirm: async (q) => (asked.push(q), "pay"), out: (l) => lines.push(l) });
  assert.equal(r.ok, true);
  assert.equal(asked.length, 0, "autopay never asks");
  assert.match(lines.join("\n"), /approval     automatic/);
  assert.equal(signed().length, 1);
  await assert.rejects(pay({ mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 30_000_000n, open, auto: { maxTinybars: 20_000_000n }, out: () => {} }), /autopay limit of 0.2 HBAR/);
  await assert.rejects(pay({ mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 1n, open, out: () => {} }), /needs a confirmation/);
  const tampered = await setup(t, { tamper: { destination: "0x" + "8".repeat(40) } });
  const bad = await pay({ mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, open: tampered.open, auto: { maxTinybars: 20_000_000n }, out: () => {} });
  assert.equal(bad.ok, false, "autopay still refuses a tampered intent");
  assert.equal(tampered.signed().length, 0);
});

test("pay says whether a failure came before or after signing, so a caller knows when a retry is safe", async (t) => {
  const base = { mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, auto: { maxTinybars: 20_000_000n }, out: () => {} };
  const hung = async () => ({
    agentKeys: async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
    close: async () => {},
  });
  const early = await pay({ ...base, open: hung }).catch((e) => e);
  assert.match(early.message, /aborted due to timeout/);
  assert.equal(early.signed, false, "nothing was signed: safe to try again");
  const { open, signed } = await setup(t);
  const late = await pay({
    ...base,
    open: async () => ({
      ...(await open()),
      execute: async () => {
        throw new Error("relayer timeout");
      },
    }),
  }).catch((e) => e);
  assert.equal(late.signed, true, "signed: never retried");
  assert.equal(signed().length, 1);
});

test("pay reconciles a lost reply: if the intent nonce was used, the payment landed and is never paid twice", async (t) => {
  const { open, signed } = await setup(t);
  const base = { mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, auto: { maxTinybars: 20_000_000n }, out: () => {} };
  const lossy = (advance) => async () => {
    const aa = await open();
    let reads = 0;
    return {
      ...aa,
      execute: async () => {
        throw new Error("socket hang up");
      },
      contexts: async (d) => {
        const c = await aa.contexts(d);
        reads++;
        return advance && reads > 1 ? c.map((x) => ({ ...x, state: { ...x.state, intentNonce: String(BigInt(x.state.intentNonce) + 1n) } })) : c;
      },
    };
  };
  const waits = [];
  const landed = await pay({ ...base, open: lossy(true), sleep: async (ms) => void waits.push(ms) });
  assert.equal(landed.ok, true);
  assert.equal(landed.reconciled, true);
  assert.equal(landed.result.txId, null);
  assert.equal(landed.plan.destination, DEST.accountId);
  assert.deepEqual(waits, [], "the first check already saw the nonce used");
  const lost = await pay({ ...base, open: lossy(false), sleep: async (ms) => void waits.push(ms), reconcileDelayMs: 5 }).catch((e) => e);
  assert.equal(lost.signed, true, "still unknown: reported as signed, so nobody retries it");
  assert.deepEqual(waits, [5], "looked once more after a pause");
  assert.equal(signed().length, 2);
});

test("pay refuses a hire's mandate that is above its manager's current leash, before signing", async (t) => {
  const { open, signed } = await setup(t);
  const base = { mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, open, auto: { maxTinybars: 20_000_000n } };
  const lines = [];
  const r = await pay({ ...base, ceiling: { maxPerTx: 25_000_000n, dailyCap: 100_000_000n }, out: (l) => lines.push(l) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.paused, { maxPerTx: "200000000", dailyCap: "500000000" });
  assert.match(lines.join("\n"), /above the 0.25 HBAR and 1 HBAR its manager may hand out now/);
  assert.equal(signed().length, 0, "nothing signed");
  const fits = await pay({ ...base, ceiling: { maxPerTx: 200_000_000n, dailyCap: 500_000_000n }, out: () => {} });
  assert.equal(fits.ok, true, "a mandate inside the leash is used as before");
});

test("pay asks Agent Accounts about one remembered key, and about every key only when it must", async (t) => {
  const { open } = await setup(t);
  const PUB = "0x02" + "cd".repeat(32);
  const OTHER = "0x03" + "77".repeat(32);
  const run = async (keyHint, { lostMandate = false } = {}) => {
    const asked = [];
    const r = await pay({
      mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, auto: { maxTinybars: 20_000_000n }, out: () => {}, keyHint,
      open: async () => {
        const aa = await open();
        return {
          ...aa,
          agentKeys: async () => [...(await aa.agentKeys()), { did: OTHER, label: "scout" }],
          contexts: async (dids) => {
            asked.push(dids);
            if (lostMandate && dids.length === 1) return [];
            return aa.contexts(dids);
          },
        };
      },
    });
    assert.equal(r.ok, true);
    return asked[0];
  };
  assert.deepEqual(await run(null), [PUB, OTHER], "no hint: every key");
  assert.deepEqual(await run(PUB), [PUB], "hint: that key only");
  assert.deepEqual(await run("0x02" + "99".repeat(32)), [PUB, OTHER], "a hint the signer does not hold is ignored");
  const fallback = [];
  await pay({
    mandate: "Burnbytes-W", to: DEST.accountId, tinybars: 10_000_000n, auto: { maxTinybars: 20_000_000n }, out: () => {}, keyHint: PUB,
    open: async () => {
      const aa = await open();
      return { ...aa, contexts: async (dids) => (fallback.push(dids.length), fallback.length === 1 ? [] : aa.contexts(dids)) };
    },
  });
  assert.deepEqual(fallback.slice(0, 2), [1, 1], "the key lost its mandate: asked again about every key (here the signer holds one)");
});

