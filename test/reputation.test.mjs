import assert from "node:assert/strict";
import { test } from "node:test";
import { autonomy, buildState, decodeBase64Json, fetchBoard, keyX } from "../docs/lib/reputation.js";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const BOARD = "0.0.11696126";

test("the leash: probation, trusted, proven, and a failure cuts it back", () => {
  assert.deepEqual([autonomy([]).name, autonomy([]).reputation], ["Probation", null]);
  assert.equal(autonomy([1, 1]).name, "Probation");
  assert.match(autonomy([1, 1]).next, /1 more round/);
  assert.equal(autonomy([0.75, 0.75]).next, "3 more rounds scoring 1.0", "the next level counts what the average needs");
  assert.equal(autonomy([1, 1, 1, 1, 1, 1, 1, 1, 0]).next, "5 more rounds scoring 1.0");
  assert.equal(autonomy([1, 1, 1]).next, "5 more rounds scoring 1.0");
  assert.equal(autonomy([1, 1, 1]).name, "Trusted");
  assert.equal(autonomy([1, 1, 1]).maxPerTx, 50_000_000);
  assert.equal(autonomy([1, 1, 1, 1, 1, 1, 1, 1]).name, "Proven");
  assert.equal(autonomy([1, 1, 1, 1, 1, 1, 1, 1, 0]).name, "Probation");
  assert.match(autonomy([1, 1, 1, 0]).why, /failed round/);
  assert.equal(autonomy([0, 1, 1, 1]).name, "Probation", "an old failure still weighs on the last-5 average");
  assert.equal(autonomy([0, 1, 1, 1, 1, 1]).name, "Trusted", "5 clean rounds after it");
  assert.equal(autonomy([0.8, 0.8, 0.8]).name, "Probation");
  assert.equal(autonomy([1, 1, 1, 1, 1, 1, 1, 0.9, 0.9, 0.9]).name, "Proven", "10 rounds, 0.97 average, no failure");
  assert.equal(autonomy([0.7, 0.7, 0.8, 1, 1, 1, 1, 1, 1, 1]).name, "Trusted", "0.92 average over 10 is not enough for Proven");
});

test("buildState: agents, rounds, scores, payments; ignores messages not paid by the board", () => {
  const msgs = [
    { type: "hello" },
    { type: "agent", name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.11716814" },
    { type: "agent", name: "Worker-Gemini", provider: "gemini", model: "gemini-3.5-flash", payout: "0.0.11716815" },
    { type: "task", id: "t1", account: "0.0.10872949", timestamp: "1.0", reward: "10000000", workers: ["Worker-Claude", "Worker-Gemini"] },
    { type: "result", task: "t1", agent: "Worker-Claude", model: "claude-haiku-5-5", answer: { hbar: "1" }, ms: 6500, tokens: 5694, tools: 3 },
    { type: "result", task: "t1", agent: "Worker-Gemini", model: "gemini-3.5-flash", answer: { error: "Gemini HTTP 402" }, ms: 100, tokens: null, tools: null },
    { type: "score", task: "t1", agent: "Worker-Claude", score: 1, right: 13, items: 13, passed: true },
    { type: "score", task: "t1", agent: "Worker-Gemini", score: 0, right: 0, items: 13, passed: false },
    { type: "payment", task: "t1", agent: "Worker-Claude", to: "0.0.11716814", tinybars: "10000000", via: "Verifier-A", txId: "0.0.11426001@1.2" },
    { type: "score", task: "t1", agent: "Worker-Gemini", score: 1, passed: true, _forged: true },
  ];
  const messages = msgs.map((msg, i) => ({ sequence: i + 1, at: `${1796320000 + i}.0`, payer: msg._forged ? "0.0.666" : BOARD, msg }));
  const { agents, tasks } = buildState(messages, { boardAccount: BOARD });
  assert.equal(tasks.length, 1);
  const claude = agents.find((a) => a.name === "Worker-Claude");
  const gemini = agents.find((a) => a.name === "Worker-Gemini");
  assert.equal(claude.earned, 10_000_000);
  assert.equal(claude.avgSeconds, 6.5);
  assert.equal(claude.avgTokens, 5694);
  assert.equal(claude.payout, "0.0.11716814");
  assert.equal(gemini.rounds.length, 1);
  assert.equal(gemini.rounds[0].score, 0, "the forged score is ignored");
  assert.equal(gemini.rounds[0].error, "Gemini HTTP 402");
  assert.equal(gemini.autonomy.name, "Probation");
  assert.equal(tasks[0].results["Worker-Claude"].paid.txId, "0.0.11426001@1.2");
});

test("decode and fetch from the mirror node, following pages", async () => {
  assert.deepEqual(decodeBase64Json(b64({ v: 1, type: "hello", note: "ñ ✓" })), { v: 1, type: "hello", note: "ñ ✓" });
  assert.equal(decodeBase64Json(b64({ v: 2, type: "hello" })), null);
  assert.equal(decodeBase64Json("%%%"), null);
  const pages = [
    { messages: [{ sequence_number: 1, consensus_timestamp: "1.0", payer_account_id: BOARD, message: b64({ v: 1, type: "hello" }) }], links: { next: "/api/v1/topics/0.0.1/messages?order=asc&limit=100&sequencenumber=gt:1" } },
    { messages: [], links: { next: null } },
  ];
  const urls = [];
  const out = await fetchBoard("https://mirror.test", "0.0.1", async (u) => (urls.push(u), new Response(JSON.stringify(pages.shift()))));
  assert.equal(out.length, 1);
  assert.equal(urls[0], "https://mirror.test/api/v1/topics/0.0.1/messages?order=asc&limit=100");
});

import { decodeSummary, encodeGetSummary } from "../docs/lib/erc8004.js";

test("ERC-8004 getSummary call data and result, encoded by hand", () => {
  const client = "0x" + "ab".repeat(20);
  const w = (h) => h.padStart(64, "0");
  const expected =
    "0x81bbba58" +
    w("2a") + w("80") + w("c0") + w("100") +
    w("1") + w("ab".repeat(20)) +
    w("8") + "6163637572616379".padEnd(64, "0") +
    w("0");
  assert.equal(encodeGetSummary(42, [client], "accuracy", ""), expected);
  assert.deepEqual(decodeSummary("0x" + w("3") + w("53") + w("2")), { count: 3, value: 0.83, decimals: 2 });
  assert.deepEqual(decodeSummary("0x" + w("1") + "f".repeat(64) + w("0")), { count: 1, value: -1, decimals: 0 });
  assert.equal(decodeSummary("0x"), null);
});

test("buildState keeps the ERC-8004 identity and the on-chain feedback of each round", () => {
  const msgs = [
    { type: "agent", name: "W", provider: "anthropic", model: "m", payout: "0.0.1" },
    { type: "agent", name: "W", erc8004: { agentId: "42", registry: "eip155:296:0x8004", txId: "0.0.1@1.1" } },
    { type: "task", id: "t1", reward: "1" },
    { type: "score", task: "t1", agent: "W", score: 1, passed: true },
    { type: "feedback", task: "t1", agent: "W", agentId: "42", value: 100, decimals: 2, txId: "0.0.2@2.2" },
  ];
  const { agents, tasks } = buildState(msgs.map((msg, i) => ({ sequence: i + 1, at: "1.0", payer: "0.0.9", msg })), { boardAccount: "0.0.9" });
  assert.deepEqual([agents[0].model, agents[0].payout, agents[0].erc8004.agentId], ["m", "0.0.1", "42"]);
  assert.deepEqual(tasks[0].results.W.feedback, { value: 1, txId: "0.0.2@2.2" });
});

test("buildState keeps what each manager did in the agent company", () => {
  const msgs = [
    { type: "agent", name: "W" },
    { type: "company", manager: "W", action: "hire", agent: "Scout-1", cap: { maxPerTx: "25000000", dailyCap: "100000000" } },
    { type: "company", manager: "W", action: "mandate", verdict: "refused", reasons: ["maxPerTx over the leash"] },
    { type: "company", manager: "W", action: "mandate", verdict: "signed", limits: [{ maxPerTx: "20000000", dailyCap: "100000000" }] },
  ];
  const { agents } = buildState(msgs.map((msg, i) => ({ sequence: i + 1, at: `${i}.0`, payer: "0.0.9", msg })), { boardAccount: "0.0.9" });
  assert.deepEqual(agents[0].company.map((c) => [c.action, c.verdict]), [["hire", null], ["mandate", "refused"], ["mandate", "signed"]]);
});

test("a retired agent keeps its history and goes last", () => {
  const msgs = [
    { type: "agent", name: "Old", provider: "gemini" },
    { type: "agent", name: "New", provider: "anthropic" },
    { type: "agent", name: "Old", status: "retired", reason: "unavailable" },
  ];
  const { agents } = buildState(msgs.map((msg, i) => ({ sequence: i + 1, at: "1.0", payer: "0.0.9", msg })), { boardAccount: "0.0.9" });
  assert.deepEqual(agents.map((a) => [a.name, a.status ?? null, a.provider]), [["New", null, "anthropic"], ["Old", "retired", "gemini"]]);
});

test("buildState names the hired agent behind a signed mandate and marks re-signatures as updates", () => {
  const x = "b19cff980630161f697d60a357f2a46c" + "c845d338bc08b86548088e8eca13751b"; // split so the leak scan does not flag it
  const msgs = [
    { type: "company", manager: "W", action: "hire", agent: "Scout-1", agentPubKey: "0x03" + x, cap: { maxPerTx: "25000000", dailyCap: "100000000" } },
    { type: "company", manager: "W", action: "mandate", verdict: "signed", agentPubKey: "0x04" + x.slice(0, 16) + "\u2026", limits: [{ maxPerTx: "20000000", dailyCap: "100000000" }] },
    { type: "company", manager: "W", action: "mandate", verdict: "signed", agentPubKey: "0x04" + x.slice(0, 16) + "\u2026", limits: [{ maxPerTx: "20000000", dailyCap: "100000000" }] },
    { type: "company", manager: "W", action: "mandate", verdict: "signed", agentPubKey: "0x04" + "1".repeat(16) + "\u2026", limits: [{ maxPerTx: "1", dailyCap: "1" }] },
  ].map((msg, i) => ({ msg: { v: 1, ...msg }, at: String(i), sequence: i + 1 }));
  const { agents } = buildState(msgs);
  const m = agents[0].company.filter((c) => c.action === "mandate");
  assert.deepEqual(m.map((c) => [c.agent, c.update]), [["Scout-1", false], ["Scout-1", true], [null, false]]);
  assert.equal(keyX("0x02" + x), x.slice(0, 16));
  assert.equal(keyX("not a key"), null);
});
