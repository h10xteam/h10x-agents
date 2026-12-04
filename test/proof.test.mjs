import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hederaClient } from "../agents/lib/hedera.mjs";
import { checkPayment, codeVersion } from "../agents/lib/proof.mjs";
import { round } from "../agents/tools/round.mjs";
import { buildState } from "../docs/lib/reputation.js";
import { HEXKEY, fakeSdk } from "./fixtures/fake-sdk.mjs";

const PLAN = { source: "0.0.11542623", destination: "0.0.11718381", tinybars: "10000000" };
const good = { status: "SUCCESS", transfers: [{ account: "0.0.11542623", tinybars: -10000000n }, { account: "0.0.11718381", tinybars: 10000000n }] };

test("checkPayment: a consensus node's record must show the signed transfer, nothing less", () => {
  assert.deepEqual(checkPayment(good, PLAN), { ok: true, problems: [] });
  const wrong = (patch) => checkPayment({ ...good, ...patch }, PLAN);
  assert.match(wrong({ status: "CONTRACT_REVERT_EXECUTED" }).problems.join(), /status CONTRACT_REVERT_EXECUTED/);
  assert.match(wrong({ transfers: [{ account: "0.0.11542623", tinybars: -10000000n }, { account: "0.0.666", tinybars: 10000000n }] }).problems.join(), /no credit .* to 0.0.11718381/);
  assert.match(wrong({ transfers: [{ account: "0.0.11542623", tinybars: -1n }, { account: "0.0.11718381", tinybars: 1n }] }).problems.join(), /no credit of 10000000/);
  assert.match(wrong({ transfers: [{ account: "0.0.11718381", tinybars: 10000000n }] }).problems.join(), /no debit .* from 0.0.11542623/);
  assert.deepEqual(checkPayment(null, PLAN).ok, false);
});

test("codeVersion: the commit checked out, from a loose ref, packed-refs or a detached HEAD; null otherwise", () => {
  const sha = "05fe9a5" + "0".repeat(33);
  const repo = (files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-git-"));
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, ".git", f)), { recursive: true });
      fs.writeFileSync(path.join(root, ".git", f), c);
    }
    return root;
  };
  assert.equal(codeVersion(repo({ HEAD: "ref: refs/heads/main\n", "refs/heads/main": `${sha}\n` })), sha);
  assert.equal(codeVersion(repo({ HEAD: "ref: refs/heads/main\n", "packed-refs": `# pack-refs\n${sha} refs/heads/main\n` })), sha);
  assert.equal(codeVersion(repo({ HEAD: `${sha}\n` })), sha);
  assert.equal(codeVersion(repo({ HEAD: "ref: ../../etc/passwd\n" })), null);
  assert.equal(codeVersion(fs.mkdtempSync(path.join(os.tmpdir(), "h10x-nogit-"))), null);
});

test("paymentRecord: asks one consensus node for the record with its children; another node if that one fails", async () => {
  const sdk = fakeSdk();
  sdk.setRecord((txId) => ({
    status: "SUCCESS",
    at: "1796354100.120965668",
    transfers: [["0.0.802", 24273480], ["0.0.11426001", -24273480]],
    children: [{ status: "SUCCESS", transfers: [["0.0.11542623", -10000000, true], ["0.0.11718381", 10000000]] }],
  }));
  const client = await hederaClient({ operator: "0.0.11696126", keyText: HEXKEY, sdk });
  const rec = await client.paymentRecord("0.0.11426001@1796354095.094989601");
  assert.equal(rec.status, "SUCCESS");
  assert.ok(["0.0.3", "0.0.5"].includes(rec.node));
  assert.deepEqual(sdk.asked.map((a) => [a.txId, a.children]), [["0.0.11426001@1796354095.094989601", true]]);
  assert.deepEqual(rec.transfers.find((t) => t.account === "0.0.11718381"), { account: "0.0.11718381", tinybars: 10000000n, approved: false });
  assert.equal(rec.transfers.find((t) => t.account === "0.0.11542623").approved, true);
  assert.ok(checkPayment(rec, PLAN).ok, "the child transfer is what moves the HBAR");

  const flaky = fakeSdk();
  flaky.setRecord((txId, node) => {
    if (node) throw new Error("PLATFORM_NOT_ACTIVE");
    return { status: "SUCCESS", transfers: [] };
  });
  const c2 = await hederaClient({ operator: "0.0.11696126", keyText: HEXKEY, sdk: flaky });
  const r2 = await c2.paymentRecord("0.0.1@1.1");
  assert.equal(r2.node, null, "answered by whichever node the SDK picked");
  assert.equal(flaky.asked.length, 2);
});

test("round: every payment is checked against a consensus node's record and the result goes on the board", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const creds = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  fs.writeFileSync(path.join(creds, "hedera-key"), `0x${HEXKEY}`);
  fs.writeFileSync(path.join(creds, "anthropic-key"), "anthropic-test-key");
  const VAULT = "0.0.10872949";
  const fetchImpl = async (u) =>
    new Response(JSON.stringify(u.includes("/api/v1/balances") ? { balances: [{ account: VAULT, balance: 1234, tokens: [] }] } : {}), { status: 200 });
  const config = {
    network: "testnet", mirror: "https://mirror.test", operator: "0.0.11696126", board: "0.0.777",
    verifier: { mandate: "Verifier-A" },
    task: { kind: "vault-balances", account: VAULT, rewardHbar: "0.1", passScore: 0.9 },
    workers: [{ name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.9001" }],
  };
  const run = async ({ record, pay }) => {
    const sdk = fakeSdk();
    sdk.setRecord(record);
    await round({
      config, env: { CREDENTIALS_DIRECTORY: creds }, home, sdk, fetchImpl, auto: true, code: "c0de" + "1".repeat(36),
      runWorkerImpl: async () => ({ text: '{"hbar":"1234","tokens":[]}', usage: null }),
      payImpl: pay,
      out: () => {},
    });
    return sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
  };
  const plan = { source: "0.0.11542623", destination: "0.0.9001", tinybars: "10000000" };
  const paid = async () => ({ ok: true, result: { txId: "0.0.11426001@5.5" }, plan });
  const onChain = () => ({ status: "SUCCESS", at: "6.0", transfers: [], children: [{ status: "SUCCESS", transfers: [["0.0.11542623", -10000000, true], ["0.0.9001", 10000000]] }] });

  const ok = await run({ record: onChain, pay: paid });
  assert.equal(ok.find((m) => m.type === "task").code, "c0de" + "1".repeat(36), "the task pins the code that scores it");
  const pm = ok.find((m) => m.type === "payment");
  assert.ok(["0.0.3", "0.0.5"].includes(pm.confirmed.by));
  assert.equal(pm.confirmed.problems, undefined);

  const lie = await run({ record: () => ({ status: "SUCCESS", transfers: [["0.0.11542623", -10000000], ["0.0.666", 10000000]] }), pay: paid });
  assert.match(lie.find((m) => m.type === "payment").confirmed.problems.join(), /no credit/);

  const gone = await run({ record: () => { throw new Error("RECORD_NOT_FOUND"); }, pay: paid });
  assert.equal(gone.find((m) => m.type === "payment").confirmed, undefined, "no confirmation claimed when the node could not be asked");

  const lost = await run({ record: onChain, pay: async () => ({ ok: true, result: { txId: null }, plan, reconciled: true }) });
  assert.equal(lost.find((m) => m.type === "payment").landed, "intent nonce used");

  const { tasks } = buildState(ok.map((msg, i) => ({ msg: { v: 1, ...msg }, at: String(i), sequence: i + 1 })));
  assert.equal(tasks[0].code, "c0de" + "1".repeat(36));
  assert.ok(tasks[0].results["Worker-Claude"].paid.confirmed.by);
});
