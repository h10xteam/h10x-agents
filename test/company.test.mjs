import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DIAMOND, DIAMOND_ID, budgetApproval, budgetPlan, companyCap, consoleOrigin, decideHederaTx, decideTypedData, expiryPlan, lastExpiry, parsePersonalSign, signingParts } from "../agents/lib/agent-wallet.mjs";
import { approveHbarAllowance, hbarAllowance, hederaClient, scheduleState } from "../agents/lib/hedera.mjs";
import { expiryCheck, expiryTest, hire } from "../agents/tools/company.mjs";
import { saveWorkerFields } from "../agents/lib/team.mjs";
import { HEXKEY, PUB, fakeSdk } from "./fixtures/fake-sdk.mjs";

const ME = "0x" + "ca".repeat(20);
const trusted = companyCap([1, 1, 1]); // Trusted: 0.5/payment, 2/day → may hand out 0.25 and 1
const config = (topic) => ({
  network: "testnet", mirror: "https://mirror.test", operator: "0.0.11696126", board: topic,
  workers: [{ name: "Worker-Claude", provider: "anthropic", model: "m", payout: "0.0.11716814" }],
});

function mandate(policies, extra = {}) {
  return {
    domain: { name: "Agent Accounts", version: "1", chainId: 296, verifyingContract: DIAMOND },
    types: {
      EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
      AssetPolicy: [{ name: "asset", type: "address" }, { name: "maxPerTx", type: "uint256" }, { name: "dailyCap", type: "uint256" }],
      MandateConfig: [{ name: "ownerEvmAddress", type: "address" }, { name: "agentPubKey", type: "bytes" }, { name: "assetPolicies", type: "AssetPolicy[]" }],
      Unused: [{ name: "x", type: "uint256" }],
    },
    primaryType: "MandateConfig",
    message: { ownerEvmAddress: ME, agentPubKey: "0x04" + "ab".repeat(64), assetPolicies: policies, ...extra },
  };
}
const HBAR = "0x" + "0".repeat(40);

test("the company rule: half of the leash it has earned, and nothing on Probation", () => {
  assert.deepEqual([trusted.level, trusted.maxPerTx, trusted.dailyCap, trusted.allowance], ["Trusted", 25_000_000n, 100_000_000n, 200_000_000n]);
  assert.equal(companyCap([1, 1, 0]).level, "Probation");
  assert.ok(consoleOrigin("https://testnet.agent-accounts.hedera.com/app"));
  assert.ok(!consoleOrigin("https://agent-accounts.hedera.com.evil.example"));
  assert.ok(!consoleOrigin("not a url"));
});

test("typed data: a mandate inside the leash is signed by the agent itself; above it, or elsewhere, refused", () => {
  const ok = decideTypedData(JSON.stringify(mandate([{ asset: HBAR, maxPerTx: "20000000", dailyCap: "100000000" }])), { address: ME, cap: trusted });
  assert.equal(ok.verdict, "auto");
  const { structs, domainFields } = signingParts(ok.td);
  assert.deepEqual(Object.keys(structs), ["MandateConfig", "AssetPolicy"], "only types reachable from the primary type");
  assert.deepEqual(domainFields.map((f) => f.name), ["name", "version", "chainId", "verifyingContract"]);

  const over = decideTypedData(mandate([{ asset: HBAR, maxPerTx: "50000000", dailyCap: "200000000" }]), { address: ME, cap: trusted });
  assert.equal(over.verdict, "refuse");
  assert.match(over.reasons.join(), /maxPerTx 50000000 is over the leash \(25000000\)/);
  assert.match(over.reasons.join(), /dailyCap 200000000 is over the leash/);
  assert.match(decideTypedData(mandate([{ asset: "0x" + "0".repeat(34) + "a419de", maxPerTx: "1", dailyCap: "1" }]), { address: ME, cap: trusted }).reasons[0], /only HBAR/);
  assert.match(decideTypedData(mandate([{ asset: HBAR, maxPerTx: "1", dailyCap: "1" }], { ownerEvmAddress: "0x" + "11".repeat(20) }), { address: ME, cap: trusted }).reasons[0], /owner/);
  assert.match(decideTypedData(mandate([]), { address: ME, cap: trusted }).reasons[0], /no limits/);
  const otherChain = mandate([{ asset: HBAR, maxPerTx: "1", dailyCap: "1" }]);
  otherChain.domain.chainId = 1;
  assert.equal(decideTypedData(otherChain, { address: ME, cap: trusted }).verdict, "refuse");
  const otherContract = mandate([{ asset: HBAR, maxPerTx: "1", dailyCap: "1" }]);
  otherContract.domain.verifyingContract = "0x" + "99".repeat(20);
  assert.match(decideTypedData(otherContract, { address: ME, cap: trusted }).reasons[0], /not Agent Accounts/);
  const login = { ...mandate([]), primaryType: "Unused", message: { x: 1 } };
  assert.equal(decideTypedData(login, { address: ME, cap: trusted }).verdict, "ask");
  assert.equal(decideTypedData("{nope", { address: ME, cap: trusted }).verdict, "refuse");
});

test("allowance: only HBAR, from this account, to Agent Accounts, up to what it earns a day", () => {
  const s = (tinybars, extra = {}) => ({ type: "AccountAllowanceApproveTransaction", payer: "0.0.11716814", hbarApprovals: [{ owner: "0.0.11716814", spender: DIAMOND_ID, tinybars }], tokenApprovals: 0, nftApprovals: 0, ...extra });
  const ctx = { accountId: "0.0.11716814", cap: trusted };
  assert.equal(decideHederaTx(s("200000000"), ctx).verdict, "auto");
  assert.match(decideHederaTx(s("300000000"), ctx).reasons[0], /over what it has earned/);
  assert.match(decideHederaTx({ ...s("1"), hbarApprovals: [{ owner: "0.0.11716814", spender: "0.0.666", tinybars: "1" }] }, ctx).reasons[0], /not Agent Accounts/);
  assert.match(decideHederaTx(s("1", { tokenApprovals: 1 }), ctx).reasons[0], /token or NFT/);
  assert.match(decideHederaTx(s("1", { payer: "0.0.1" }), ctx).reasons.at(-1), /paid by 0\.0\.1/);
  assert.equal(decideHederaTx({ type: "TokenAssociateTransaction", hbarApprovals: [] }, ctx).verdict, "ask");
});

test("earned budget: refilled under half of what it earned for its hires, cut over it; refills per day are limited, cuts never", () => {
  const proven = companyCap(Array(9).fill(1));
  const probation = companyCap([1, 1, 0.2]);
  assert.deepEqual(budgetPlan({ remaining: 30_000_000n, cap: proven }), { action: "refill", target: 250_000_000n });
  assert.deepEqual(budgetPlan({ remaining: 200_000_000n, cap: proven }), { action: "keep", target: 250_000_000n });
  assert.deepEqual(budgetPlan({ remaining: 250_000_000n, cap: proven }), { action: "keep", target: 250_000_000n });
  assert.deepEqual(budgetPlan({ remaining: 240_000_000n, cap: probation }), { action: "cut", target: 25_000_000n });
  assert.deepEqual(budgetPlan({ remaining: 30_000_000n, cap: trusted }), { action: "refill", target: 100_000_000n });
  assert.equal(budgetPlan({ remaining: 0n, cap: proven, refillsToday: 3 }).action, "keep");
  assert.match(budgetPlan({ remaining: 0n, cap: proven, refillsToday: 3 }).why, /already refilled 3/);
  assert.equal(budgetPlan({ remaining: 240_000_000n, cap: probation, refillsToday: 9 }).action, "cut");
  // the approval it signs passes the same rule as an allowance asked for from the console
  assert.equal(decideHederaTx(budgetApproval("0.0.11716814", 250_000_000n), { accountId: "0.0.11716814", cap: proven }).verdict, "auto");
  assert.equal(decideHederaTx(budgetApproval("0.0.11716814", 600_000_000n), { accountId: "0.0.11716814", cap: proven }).verdict, "refuse");
});

test("budget on chain: the remaining allowance read from the mirror node, the approval signed and paid by the worker", async () => {
  const json = (o) => new Response(JSON.stringify(o), { status: 200 });
  const seen = [];
  const left = await hbarAllowance("https://mirror.test", "0.0.11716814", DIAMOND_ID, async (u) => (seen.push(u), json({ allowances: [{ owner: "0.0.11716814", spender: DIAMOND_ID, amount: 30000000, amount_granted: 100000000 }] })));
  assert.equal(left, 30_000_000n, "what remains, not what was granted");
  assert.deepEqual(seen, [`https://mirror.test/api/v1/accounts/0.0.11716814/allowances/crypto?spender.id=${DIAMOND_ID}`]);
  assert.equal(await hbarAllowance("https://mirror.test", "0.0.11716814", DIAMOND_ID, async () => json({ allowances: [] })), 0n);
  const sdk = fakeSdk();
  const r = await approveHbarAllowance({ sdk, accountId: "0.0.11716814", keyDer: "der-secret-claude", spender: DIAMOND_ID, tinybars: 250_000_000n });
  const tx = sdk.sent.find((s) => s.kind === "allowances");
  assert.deepEqual(tx.list, [["HBAR", "0.0.11716814", DIAMOND_ID, "250000000 tinybars"]]);
  assert.equal(tx.maxFee, "300000000 tinybars");
  assert.deepEqual([r.status, r.txId], ["SUCCESS", "0.0.11696126@1700000001.0"]);
});

test("personal_sign in either parameter order, only for this address", () => {
  const hex = "0x" + Buffer.from("Link this wallet").toString("hex");
  assert.equal(parsePersonalSign([hex, ME], ME).text, "Link this wallet");
  assert.equal(parsePersonalSign([ME, "plain text"], ME).text, "plain text");
  assert.throws(() => parsePersonalSign([hex, "0x" + "11".repeat(20)], ME), /another address/);
});

test("hire: only a worker that earned it; a new key in the signer, announced on the board", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}`);
  const env = { CREDENTIALS_DIRECTORY: dir };
  const b64 = (o) => Buffer.from(JSON.stringify({ v: 1, ...o })).toString("base64");
  const boardMsgs = (scores) => [
    { type: "agent", name: "Worker-Claude" },
    ...scores.flatMap((s, i) => [{ type: "task", id: `t${i}` }, { type: "score", task: `t${i}`, agent: "Worker-Claude", score: s, passed: s >= 0.9 }]),
  ].map((m, i) => ({ sequence_number: i + 1, consensus_timestamp: `${i}.0`, payer_account_id: "0.0.11696126", message: b64(m) }));
  const mirror = (scores) => async () => new Response(JSON.stringify({ messages: boardMsgs(scores), links: {} }));
  const created = [];
  const open = async () => ({ createAgentKey: async (label) => (created.push(label), { did: "0x02" + "cd".repeat(32), label }), close: async () => {} });
  const sdk = fakeSdk();
  const lines = [];
  const r = await hire({ manager: "Worker-Claude", hireName: "Scout-1", config: config("0.0.777"), env, open, sdk, fetchImpl: mirror([1, 1, 1]), out: (l) => lines.push(l) });
  assert.equal(r.did, "0x02" + "cd".repeat(32));
  assert.deepEqual(created, ["Scout-1"]);
  const msg = JSON.parse(sdk.sent.find((s) => s.kind === "submit").message);
  assert.deepEqual([msg.type, msg.action, msg.agent, msg.cap.maxPerTx], ["company", "hire", "Scout-1", "25000000"]);
  assert.match(lines.join("\n"), /at most 0\.25 HBAR per payment and 1 HBAR a day/);
  await assert.rejects(hire({ manager: "Worker-Claude", hireName: "Scout-2", config: config("0.0.777"), env, open, sdk: fakeSdk(), fetchImpl: mirror([1, 0]) }), /Probation: it has not earned/);
  await assert.rejects(hire({ manager: "Worker-Claude", hireName: "bad name!", config: config("0.0.777"), env, open, sdk: fakeSdk(), fetchImpl: mirror([1, 1, 1]) }), /short name/);
});

test("the budget closes by itself: a passed round moves its scheduled expiry forward, nothing else does", () => {
  const H = 3_600_000;
  const now = 1_796_500_000_000;
  const at = (ms) => ({ scheduleId: "0.0.555", expiresAt: ms });
  // no expiry yet, a passed round, a budget: one is scheduled 6 hours ahead
  assert.deepEqual(expiryPlan({ now, pending: null, passed: true, budget: 250_000_000n }), { action: "schedule", expiresAt: now + 6 * H, replaces: null });
  // more than 3 hours left: kept, no fee
  const far = expiryPlan({ now, pending: at(now + 4 * H), passed: true, budget: 250_000_000n });
  assert.equal(far.action, "keep");
  assert.match(far.why, /closes on its own in 4 h/);
  // under 3 hours left and passed: re-earned, a new one and the old one replaced
  assert.deepEqual(expiryPlan({ now, pending: at(now + 2 * H), passed: true, budget: 250_000_000n }), { action: "renew", expiresAt: now + 6 * H, replaces: "0.0.555" });
  // a round it did not pass never moves it
  const failed = expiryPlan({ now, pending: at(now + 2 * H), passed: false, budget: 250_000_000n });
  assert.equal(failed.action, "keep");
  assert.match(failed.why, /did not pass: it closes in 2 h/);
  // a budget left without a deadline gets one even in a round it did not pass (not a renewal; closing sooner is safe)
  assert.deepEqual(expiryPlan({ now, pending: null, passed: false, budget: 25_000_000n }), { action: "schedule", expiresAt: now + 6 * H, replaces: null, why: "a budget without a deadline gets one" });
  assert.equal(expiryPlan({ now, pending: at(now - H), passed: false, budget: 25_000_000n }).action, "schedule");
  assert.equal(expiryPlan({ now, pending: null, passed: false, budget: 0n }).action, "keep", "nothing to close");
  // the old one already ran (the budget was closed): a fresh one, nothing to replace
  assert.deepEqual(expiryPlan({ now, pending: at(now - H), passed: true, budget: 250_000_000n }), { action: "schedule", expiresAt: now + 6 * H, replaces: null });
  // nothing left to close: no fee
  assert.equal(expiryPlan({ now, pending: null, passed: true, budget: 0n }).action, "keep");
  // hours are configurable
  assert.equal(expiryPlan({ now, pending: null, passed: true, budget: 1n, hours: 2 }).expiresAt, now + 2 * H);
  // the last expiry on the board
  const company = [
    { action: "expiry", scheduleId: "0.0.1", expiresAt: "1796400000" },
    { action: "budget", verdict: "refill" },
    { action: "expiry", scheduleId: "0.0.2", expiresAt: "1796421600" },
  ];
  assert.deepEqual(lastExpiry(company), { scheduleId: "0.0.2", expiresAt: 1_796_421_600_000 });
  assert.equal(lastExpiry([{ action: "budget" }]), null);
  // with the expiry on, a refill needs a passed round; a cut never waits
  const proven = companyCap(Array(9).fill(1));
  assert.deepEqual(budgetPlan({ remaining: 30_000_000n, cap: proven, passed: false }), { action: "keep", target: 250_000_000n, why: "no refill in a round it did not pass" });
  assert.equal(budgetPlan({ remaining: 900_000_000n, cap: proven, passed: false }).action, "cut");
});

test("the expiry schedule: an approval of 0 HBAR from the manager, run at its time, paid and deletable only by the board", async () => {
  const sdk = fakeSdk();
  const board = await hederaClient({ operator: "0.0.11696126", keyText: HEXKEY, sdk });
  const expiresAt = Date.UTC(2026, 11, 6, 15, 14);
  const s = await board.scheduleAllowanceExpiry({ owner: "0.0.11716814", ownerKeyDer: "der-secret-claude", spender: DIAMOND_ID, expiresAt, memo: "closes unless re-earned" });
  const tx = sdk.sent.find((x) => x.kind === "schedule");
  assert.deepEqual(tx.inner, { kind: "allowances", list: [["HBAR", "0.0.11716814", DIAMOND_ID, "0 tinybars"]] });
  assert.deepEqual([tx.payer, tx.admin, tx.waitForExpiry, tx.expires, tx.frozen], ["0.0.11696126", PUB, true, "2026-12-06T15:14:00.000Z", true]);
  assert.deepEqual(tx.signedBy, ["der-secret-claude"], "the manager's key signs the approval inside it");
  assert.equal(s.scheduleId, "0.0.55501");
  assert.deepEqual([s.status, s.signed.manager, s.signed.board], ["SUCCESS", true, true]);
  assert.ok(!sdk.sent.some((x) => x.kind === "schedule-sign"));
  // if the manager's signature did not stick, it signs the schedule again
  const sdk2 = fakeSdk();
  sdk2.setScheduleSigners([]);
  const board2 = await hederaClient({ operator: "0.0.11696126", keyText: HEXKEY, sdk: sdk2 });
  const s2 = await board2.scheduleAllowanceExpiry({ owner: "0.0.11716814", ownerKeyDer: "der-secret-claude", spender: DIAMOND_ID, expiresAt });
  assert.deepEqual(sdk2.sent.find((x) => x.kind === "schedule-sign").signedBy, ["der-secret-claude"]);
  assert.equal(s2.signed.manager, true);
  // deleting: done, or already gone; anything else is an error
  assert.equal((await board.deleteSchedule("0.0.555")).gone, true);
  assert.equal(sdk.sent.at(-1).kind, "schedule-delete");
  sdk.failScheduleDelete("SCHEDULE_ALREADY_EXECUTED");
  assert.deepEqual(await board.deleteSchedule("0.0.555"), { gone: true, status: "SCHEDULE_ALREADY_EXECUTED", txId: null });
  sdk.failScheduleDelete("SCHEDULE_PENDING_EXPIRATION");
  await assert.rejects(board.deleteSchedule("0.0.555"), /SCHEDULE_PENDING_EXPIRATION/);
  // the mirror node's view of a schedule
  const st = await scheduleState("https://mirror.test", "0.0.555", async (u) =>
    (assert.equal(u, "https://mirror.test/api/v1/schedules/0.0.555"), new Response(JSON.stringify({ expiration_time: "1796570040.000000000", executed_timestamp: "1796570041.1", deleted: false, wait_for_expiry: true, signatures: [{}, {}] }))));
  assert.deepEqual(st, { expiresAt: "1796570040.000000000", executedAt: "1796570041.1", deleted: false, waitForExpiry: true, signatures: 2 });
});

test("expiry-test: a short real expiry, only if it runs before the next round; expiry-check reads what the network did", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  saveWorkerFields(home, "Worker-Claude", { accountId: "0.0.11716814", keyFile: "/k/claude.der" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}`);
  const env = { CREDENTIALS_DIRECTORY: dir };
  const cfg = { ...config("0.0.777"), company: { budget: { manager: "Worker-Claude", for: "Scout-1" } } };
  const mirror = async (u) => {
    if (u.includes("/allowances/crypto")) return new Response(JSON.stringify({ allowances: [{ spender: DIAMOND_ID, amount: 220000000 }] }));
    if (u.includes("/schedules/")) return new Response(JSON.stringify({ expiration_time: "1796570040.0", executed_timestamp: "1796570041.5", deleted: false, wait_for_expiry: true, signatures: [{}, {}] }));
    if (u.includes("/topics/")) {
      // the rounds' expiry, still live (due at 12:00 UTC)
      const msg = { v: 1, type: "company", manager: "Worker-Claude", action: "expiry", verdict: "schedule", scheduleId: "0.0.4242", expiresAt: String(Date.UTC(2026, 11, 6, 12, 0) / 1000) };
      return new Response(JSON.stringify({ messages: [{ sequence_number: 1, consensus_timestamp: "1796540000.0", payer_account_id: "0.0.11696126", message: Buffer.from(JSON.stringify(msg)).toString("base64") }] }));
    }
    return new Response("{}");
  };
  const at = (h, m) => () => Date.UTC(2026, 11, 6, h, m);
  const lines = [];
  const sdk = fakeSdk();
  const s = await expiryTest({ manager: "Worker-Claude", minutes: 10, config: cfg, env, sdk, home, fetchImpl: mirror, now: at(7, 20), readKey: () => "der-secret-claude", out: (l) => lines.push(l) });
  assert.equal(s.scheduleId, "0.0.55501");
  const sched = sdk.sent.find((x) => x.kind === "schedule");
  assert.equal(sched.expires, "2026-12-06T07:30:00.000Z");
  const msg = JSON.parse(sdk.sent.find((x) => x.kind === "submit").message);
  assert.deepEqual([msg.action, msg.verdict, msg.agent, msg.scheduleId, msg.minutes], ["expiry", "test", "Scout-1", "0.0.55501", 10]);
  assert.deepEqual([sdk.sent.find((x) => x.kind === "schedule-delete")?.id, msg.replaces, msg.deleted], ["0.0.4242", "0.0.4242", "SUCCESS"], "the rounds' live expiry is replaced, none left behind");
  assert.match(lines.join("\n"), /2\.2 HBAR now[\s\S]*sets it to 0 at 2026-12-06 07:30 UTC/);
  // too close to the next round at :14: refused before anything is sent
  const late = fakeSdk();
  await assert.rejects(expiryTest({ manager: "Worker-Claude", minutes: 10, config: cfg, env, sdk: late, home, fetchImpl: mirror, now: at(8, 2), readKey: () => "der-secret-claude", out: () => {} }), /too close to the next round/);
  assert.equal(late.sent.length, 0);
  await assert.rejects(expiryTest({ manager: "Worker-Claude", minutes: 90, config: cfg, env, home }), /3 to 40/);
  await assert.rejects(expiryTest({ manager: "Worker-Sonnet", minutes: 10, config: cfg, env, home }), /no budget/);
  const seen = [];
  const st = await expiryCheck({ scheduleId: "0.0.55501", config: cfg, home, fetchImpl: mirror, out: (l) => seen.push(l) });
  assert.equal(st.executedAt, "1796570041.5");
  assert.match(seen.join("\n"), /run by the network at .* 2 signature\(s\)[\s\S]*2\.2 HBAR now/);
});
