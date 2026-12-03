import assert from "node:assert/strict";
import { test } from "node:test";
import { autonomy, buildState, decodeBase64Json, fetchBoard } from "../docs/lib/reputation.js";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const BOARD = "0.0.11696126";

test("the leash: probation, trusted, proven, and a failure cuts it back", () => {
  assert.deepEqual([autonomy([]).name, autonomy([]).reputation], ["Probation", null]);
  assert.equal(autonomy([1, 1]).name, "Probation");
  assert.match(autonomy([1, 1]).next, /1 more round/);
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
