import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { extractJson, mirrorTool, pickGeminiModel, runClaude, runGemini } from "../agents/lib/llm.mjs";
import { loadTeam, saveWorkerFields, teamFile } from "../agents/lib/team.mjs";
import { compactAnswer, consensusTimestamp, score, taskPrompt, truthAt } from "../agents/lib/verify.mjs";
import { round } from "../agents/tools/round.mjs";
import { ledgerFile, spentToday } from "../agents/lib/autopay.mjs";
import { accounts } from "../agents/tools/team.mjs";
import { HEXKEY, fakeSdk } from "./fixtures/fake-sdk.mjs";

const VAULT = "0.0.10872949";
const TRUTH_ROW = { account: VAULT, balance: 1234, tokens: [{ token_id: "0.0.10754526", balance: 500 }, { token_id: "0.0.10759263", balance: 0 }] };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status });

function creds(names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  const files = { "hedera-key": `0x${HEXKEY}`, "anthropic-key": "anthropic-test-key", "gemini-key": "gemini-test-key" };
  for (const n of names) fs.writeFileSync(path.join(dir, n), files[n]);
  return { CREDENTIALS_DIRECTORY: dir };
}

const config = {
  network: "testnet",
  mirror: "https://mirror.test",
  operator: "0.0.11696126",
  board: "0.0.777",
  verifier: { mandate: "Verifier-A" },
  task: { kind: "vault-balances", account: VAULT, rewardHbar: "0.1", passScore: 0.9 },
  workers: [
    { name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.9001" },
    { name: "Worker-Gemini", provider: "gemini", model: "gemini-3.5-flash", payout: null },
  ],
};

test("extractJson finds the first JSON object, also inside prose or a code fence", () => {
  assert.deepEqual(extractJson('Here:\n```json\n{"hbar":"1","tokens":[{"x":"}"}]}\n```'), { hbar: "1", tokens: [{ x: "}" }] });
  assert.deepEqual(extractJson('{bad} then {"a":1}'), { a: 1 });
  assert.equal(extractJson("no json"), null);
  // with `want`: a reply cut off mid-object is not read from a complete inner piece
  const cut = '{"rebalance":{"action":"trade","sell":"a"},"keeper":{"action":"ho';
  assert.deepEqual(extractJson(cut), { action: "trade", sell: "a" }, "without want, the first complete object");
  assert.equal(extractJson(cut, { want: ["rebalance", "keeper"] }), null);
  assert.deepEqual(extractJson('note {"x":1} then {"rebalance":{"action":"hold"},"keeper":{"action":"hold"}}', { want: ["rebalance", "keeper"] }), { rebalance: { action: "hold" }, keeper: { action: "hold" } });
});

test("mirror tool: only /api/v1 paths of the configured mirror", async () => {
  const seen = [];
  const tool = mirrorTool("https://mirror.test", async (u) => (seen.push(u), json({ ok: 1 })));
  assert.equal(await tool({ path: "/api/v1/accounts/0.0.2" }), '{"ok":1}');
  assert.match(await tool({ path: "https://evil.example/x" }), /must start/);
  assert.match(await tool({ path: "/api/v1/../../x y" }), /must start/);
  assert.deepEqual(seen, ["https://mirror.test/api/v1/accounts/0.0.2"]);
});

test("Claude loop: tool_use → tool_result → final text", async () => {
  const bodies = [];
  const replies = [
    { content: [{ type: "tool_use", id: "u1", name: "mirror_get", input: { path: "/api/v1/balances?account.id=0.0.1" } }], usage: { input_tokens: 10, output_tokens: 5 } },
    { content: [{ type: "text", text: '{"hbar":"1","tokens":[]}' }], usage: { input_tokens: 20, output_tokens: 7 }, model: "claude-haiku-5-5" },
  ];
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    assert.equal(init.headers["x-api-key"], "k");
    bodies.push(JSON.parse(init.body));
    return json(replies.shift());
  };
  const r = await runClaude({ key: "k", model: "claude-haiku-5-5", system: "s", prompt: "p", tool: async () => "TOOL OUT", fetchImpl });
  assert.equal(r.text, '{"hbar":"1","tokens":[]}');
  assert.deepEqual(r.usage, { input: 30, output: 12, toolCalls: 1 });
  assert.equal(bodies[0].max_tokens, 4000);
  assert.deepEqual(bodies[1].messages.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "TOOL OUT" }] });
  assert.equal(bodies[0].tools[0].name, "mirror_get");
});

test("Gemini loop: functionCall → functionResponse, and a retired model falls back to the newest flash", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url.includes("gemini-old:generateContent")) return json({ error: "gone" }, 404);
    if (url.endsWith("/models?pageSize=200")) {
      return json({ models: [{ name: "models/gemini-3.0-flash", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-9-pro", supportedGenerationMethods: ["generateContent"] }] });
    }
    const body = JSON.parse(init.body);
    assert.equal(init.headers["x-goog-api-key"], "AQ.k");
    if (body.contents.length === 1) {
      return json({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "mirror_get", args: { path: "/api/v1/x" } }, thoughtSignature: "sig" }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } });
    }
    assert.equal(body.contents[1].parts[0].thoughtSignature, "sig", "the model turn must be sent back as it came");
    assert.deepEqual(body.contents[2], { role: "user", parts: [{ functionResponse: { name: "mirror_get", response: { content: "OUT" } } }] });
    return json({ candidates: [{ content: { role: "model", parts: [{ text: '{"hbar":"2","tokens":[]}' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } });
  };
  const r = await runGemini({ key: "AQ.k", model: "gemini-old", system: "s", prompt: "p", tool: async () => "OUT", fetchImpl });
  assert.equal(r.model, "gemini-3.5-flash");
  assert.equal(r.text, '{"hbar":"2","tokens":[]}');
  assert.deepEqual(r.usage, { input: 7, output: 3, toolCalls: 1 });
  assert.equal(await pickGeminiModel({ key: "AQ.k", wanted: "gemini-3.0-flash", fetchImpl }), "gemini-3.0-flash");
});

test("score: exact balances, missing zero tokens are fine, extra tokens and wrong numbers count against", async () => {
  const truth = await truthAt("https://mirror.test", VAULT, "1.0", async (u) => {
    assert.equal(u, `https://mirror.test/api/v1/balances?account.id=${VAULT}&timestamp=1.0`);
    return json({ balances: [TRUTH_ROW] });
  });
  assert.deepEqual(score(truth, { hbar: "1234", tokens: [{ token_id: "0.0.10754526", balance: "500" }] }), { score: 1, right: 3, items: 3, wrong: [] });
  const half = score(truth, { hbar: 1234, tokens: [{ token_id: "0.0.10754526", balance: "5.00" }, { token_id: "0.0.1", balance: "1" }] });
  assert.equal(half.right, 2);
  assert.equal(half.items, 4);
  assert.equal(half.score, 0.5);
  assert.equal(score(truth, { hbar: "1234" }).score, 0);
  assert.equal(score(truth, null).wrong[0], "answer is not the requested JSON");
  assert.deepEqual(compactAnswer({ hbar: "1", tokens: [{ token_id: "0.0.10754526", balance: "5" }] }), { hbar: "1", t: { 10754526: "5" } });
  assert.equal(consensusTimestamp(1796319446797), "1796319446.797000000");
  assert.match(taskPrompt({ id: "t1", account: VAULT, timestamp: "1.0" }), /0\.0\.10872949 at consensus timestamp 1\.0/);
});

test("team accounts: one funded account per worker, key kept in the box and never printed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const sdk = fakeSdk();
  const lines = [];
  const made = await accounts({ config: { ...config, workers: config.workers.map((w) => ({ ...w, payout: null })) }, env: creds(["hedera-key"]), sdk, home, out: (l) => lines.push(l) });
  assert.deepEqual(made.map((m) => m.accountId), ["0.0.9001", "0.0.9002"]);
  assert.equal(sdk.sent.filter((s) => s.kind === "account").length, 2);
  assert.equal(sdk.sent.find((s) => s.kind === "account").initial, "100000000 tinybars");
  const announce = JSON.parse(sdk.sent.find((s) => s.kind === "submit").message);
  assert.deepEqual([announce.type, announce.name, announce.payout], ["agent", "Worker-Claude", "0.0.9001"]);
  assert.ok(!lines.join("\n").includes("der-secret"));
  const keyFile = path.join(home, ".h10x", "keys", "Worker-Claude.der");
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), "der-secret-1");
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(teamFile(home)).mode & 0o777, 0o600);
  assert.deepEqual(loadTeam({ workers: [{ name: "Worker-Gemini" }] }, home).map((w) => w.payout), ["0.0.9002"]);
  const again = await accounts({ config: { ...config, workers: config.workers.map((w) => ({ ...w, payout: null })) }, env: creds(["hedera-key"]), sdk, home, out: () => {} });
  assert.deepEqual(again, []);
});

test("round: task, both workers, measured scores, pays only who earned it, all on the board", async () => {
  const sdk = fakeSdk();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const fetchImpl = async (u) => (u.includes("/api/v1/balances") ? json({ balances: [TRUTH_ROW] }) : json({}));
  const answers = {
    anthropic: '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}',
    gemini: 'Sure! {"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"50"}]}',
  };
  const paid = [];
  const lines = [];
  const r = await round({
    config,
    env: creds(["hedera-key", "anthropic-key", "gemini-key"]),
    home,
    sdk,
    fetchImpl,
    now: () => 1796319446797,
    runWorkerImpl: async (provider, args) => {
      assert.match(args.prompt, /0\.0\.10872949/);
      assert.equal(args.key, provider === "anthropic" ? "anthropic-test-key" : "gemini-test-key");
      return { text: answers[provider], usage: { input: 10, output: 5, toolCalls: 2 }, model: `${provider}-m` };
    },
    payImpl: async (a) => (paid.push(a), { ok: true, result: { txId: "0.0.11426001@1.2" } }),
    out: (l) => lines.push(l),
  });
  const text = lines.join("\n");
  const board = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
  assert.deepEqual(board.map((m) => m.type), ["task", "result", "result", "score", "score", "payment"]);
  assert.equal(board[0].timestamp, "1796319416.797000000");
  assert.equal(board[0].reward, "10000000");
  assert.deepEqual(board[1].answer, { hbar: "1234", t: { 10754526: "500" } });
  assert.deepEqual(board.filter((m) => m.type === "score").map((m) => [m.agent, m.score, m.passed]), [["Worker-Claude", 1, true], ["Worker-Gemini", 0.667, false]]);
  assert.equal(paid.length, 1);
  assert.deepEqual([paid[0].mandate, paid[0].to, paid[0].tinybars], ["Verifier-A", "0.0.9001", 10_000_000n]);
  assert.deepEqual([board[5].agent, board[5].txId], ["Worker-Claude", "0.0.11426001@1.2"]);
  assert.match(text, /Worker-Claude\s+score 1 · paid 0.1 HBAR/);
  assert.equal(r.results.length, 2);

  // without a Gemini key the Gemini worker is skipped, and --no-pay pays nothing
  const sdk2 = fakeSdk();
  const paid2 = [];
  await round({ config, env: creds(["hedera-key", "anthropic-key"]), home, sdk: sdk2, fetchImpl, noPay: true, runWorkerImpl: async () => ({ text: answers.anthropic, usage: null }), payImpl: async (a) => (paid2.push(a), { ok: true }), out: () => {} });
  const types2 = sdk2.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message).type);
  assert.deepEqual(types2, ["task", "result", "score"]);
  assert.equal(paid2.length, 0);
});

test("round --auto: pays without asking, inside the per-round and per-day autopay limits", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const fetchImpl = async (u) => (u.includes("/api/v1/balances") ? json({ balances: [TRUTH_ROW] }) : json({}));
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const both = { ...config, workers: config.workers.map((w) => ({ ...w, payout: w.payout ?? "0.0.9002" })) };
  const run = async (cfg) => {
    const paid = [];
    const lines = [];
    await round({
      config: cfg,
      env: creds(["hedera-key", "anthropic-key", "gemini-key"]),
      home,
      sdk: fakeSdk(),
      fetchImpl,
      auto: true,
      now: () => 1796319446797,
      runWorkerImpl: async () => ({ text: good, usage: null }),
      payImpl: async (a) => (paid.push(a), { ok: true, result: { txId: "0.0.1@1.1" } }),
      out: (l) => lines.push(l),
    });
    return { paid, text: lines.join("\n") };
  };
  const a = await run({ ...both, autopay: { maxPerPaymentHbar: "0.2", maxPerRoundHbar: "0.15", maxPerDayHbar: "1" } });
  assert.equal(a.paid.length, 1, "the second payment would pass 0.15 HBAR in the round");
  assert.deepEqual(a.paid[0].auto, { maxTinybars: 20_000_000n });
  assert.equal(a.paid[0].confirm, undefined);
  assert.match(a.text, /over the autopay limit of 0.15 HBAR per round/);
  assert.equal(spentToday(home, "2026-12-03"), 10_000_000n);
  assert.equal(fs.statSync(ledgerFile(home)).mode & 0o777, 0o600);
  const b = await run({ ...both, autopay: { maxPerPaymentHbar: "0.2", maxPerRoundHbar: "1", maxPerDayHbar: "0.2" } });
  assert.equal(b.paid.length, 1, "only 0.1 HBAR left today");
  assert.match(b.text, /autopay limit of 0.2 HBAR a day is reached/);
  assert.equal(spentToday(home, "2026-12-03"), 20_000_000n);
  assert.equal(spentToday(home, "2026-12-04"), 0n, "a new day starts from zero");
});

test("second opinion: the manager pays the worker that confirmed its answer, through its hire, only when both agree", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const fetchImpl = async (u) => (u.includes("/api/v1/balances") ? json({ balances: [TRUTH_ROW] }) : json({}));
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const cfg = {
    ...config,
    workers: config.workers.map((w) => ({ ...w, payout: w.payout ?? "0.0.9002" })),
    company: { secondOpinion: { manager: "Worker-Claude", via: "Scout-1", to: "Worker-Gemini", share: 0.2 } },
  };
  const run = async (answers) => {
    const paid = [];
    const sdk = fakeSdk();
    await round({
      config: cfg, env: creds(["hedera-key", "anthropic-key", "gemini-key"]), home, sdk, fetchImpl, auto: true,
      runWorkerImpl: async (provider) => ({ text: answers[provider], usage: null }),
      payImpl: async (a) => (paid.push(a), { ok: true, result: { txId: `0.0.1@${paid.length}.0` } }),
      out: () => {},
    });
    return { paid, board: sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message)) };
  };
  const agree = await run({ anthropic: good, gemini: good });
  assert.deepEqual(agree.paid.map((p) => [p.mandate, p.to, p.tinybars]), [
    ["Verifier-A", "0.0.9001", 10_000_000n],
    ["Verifier-A", "0.0.9002", 10_000_000n],
    ["Scout-1", "0.0.9002", 2_000_000n],
  ]);
  assert.deepEqual(agree.paid[2].auto, { maxTinybars: 2_000_000n });
  const so = agree.board.find((m) => m.action === "second-opinion");
  assert.deepEqual([so.manager, so.agent, so.to, so.tinybars, so.txId], ["Worker-Claude", "Scout-1", "Worker-Gemini", "2000000", "0.0.1@3.0"]);
  const disagree = await run({ anthropic: good, gemini: '{"hbar":"1234","tokens":[]}' });
  assert.ok(!disagree.paid.some((p) => p.mandate === "Scout-1"), "no fee when the answers differ");
});

test("round payments share one Agent Accounts session, and retry once only when nothing was signed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const fetchImpl = async (u) => (u.includes("/api/v1/balances") ? json({ balances: [TRUTH_ROW] }) : json({}));
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const cfg = {
    ...config,
    workers: config.workers.map((w) => ({ ...w, payout: w.payout ?? "0.0.9002" })),
    company: { secondOpinion: { manager: "Worker-Claude", via: "Scout-1", to: "Worker-Gemini", share: 0.2 } },
  };
  const run = async (failAt) => {
    let opened = 0;
    let closed = 0;
    const calls = [];
    const sdk = fakeSdk();
    await round({
      config: cfg, env: creds(["hedera-key", "anthropic-key", "gemini-key"]), home, sdk, fetchImpl, auto: true, retryDelayMs: 0,
      runWorkerImpl: async () => ({ text: good, usage: null }),
      openImpl: async () => (opened++, { close: async () => void closed++ }),
      payImpl: async (a) => {
        calls.push(`${a.mandate}>${a.to}`);
        const aa = await a.open();
        await aa.close();
        const f = failAt[calls.length];
        if (f) throw Object.assign(new Error("The operation was aborted due to timeout"), { signed: f === "before" ? false : true });
        return { ok: true, result: { txId: `0.0.1@${calls.length}.0` } };
      },
      out: () => {},
    });
    const board = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
    return { opened, closed, calls, paid: board.filter((m) => m.type === "payment").map((m) => m.to), so: board.some((m) => m.action === "second-opinion") };
  };
  const fine = await run({});
  assert.deepEqual([fine.opened, fine.closed], [1, 1], "three payments, one session, closed once");
  assert.deepEqual(fine.calls, ["Verifier-A>0.0.9001", "Verifier-A>0.0.9002", "Scout-1>0.0.9002"]);
  const before = await run({ 2: "before" });
  assert.deepEqual(before.calls, ["Verifier-A>0.0.9001", "Verifier-A>0.0.9002", "Verifier-A>0.0.9002", "Scout-1>0.0.9002"], "retried once");
  assert.deepEqual(before.paid, ["0.0.9001", "0.0.9002"]);
  assert.deepEqual([before.opened, before.closed], [2, 2], "the retry runs on a fresh session");
  assert.ok(before.so);
  const after = await run({ 2: "after" });
  assert.deepEqual(after.calls, ["Verifier-A>0.0.9001", "Verifier-A>0.0.9002", "Scout-1>0.0.9002"], "a payment that may be signed is never retried");
  assert.deepEqual(after.paid, ["0.0.9001"]);
  const twice = await run({ 2: "before", 3: "before" });
  assert.equal(twice.calls.filter((c) => c === "Verifier-A>0.0.9002").length, 2, "one retry at most");
});

test("a hire is paid through only while its mandate fits the manager's current leash, measured on the board", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const fetchImpl = async (u) => (u.includes("/api/v1/balances") ? json({ balances: [TRUTH_ROW] }) : json({}));
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const cfg = {
    ...config,
    workers: config.workers.map((w) => ({ ...w, payout: w.payout ?? "0.0.9002" })),
    company: { secondOpinion: { manager: "Worker-Claude", via: "Scout-1", to: "Worker-Gemini", share: 0.2 } },
  };
  // the manager's past rounds on the board: score messages for earlier tasks
  const history = (scores) =>
    scores.flatMap((sc, i) => [
      { sequence: 2 * i + 1, at: `${i}.0`, payer: config.operator, msg: { v: 1, type: "task", id: `t${i}`, workers: ["Worker-Claude"] } },
      { sequence: 2 * i + 2, at: `${i}.1`, payer: config.operator, msg: { v: 1, type: "score", task: `t${i}`, agent: "Worker-Claude", score: sc, passed: sc >= 0.9 } },
    ]);
  const run = async ({ board, scout = { ok: true, result: { txId: "0.0.1@9.0" } } }) => {
    const paid = [];
    const sdk = fakeSdk();
    await round({
      config: cfg, env: creds(["hedera-key", "anthropic-key", "gemini-key"]), home, sdk, fetchImpl, auto: true, retryDelayMs: 0,
      runWorkerImpl: async () => ({ text: good, usage: null }),
      readBoardImpl: async () => (board instanceof Error ? Promise.reject(board) : board),
      payImpl: async (a) => (paid.push(a), a.mandate === "Scout-1" ? scout : { ok: true, result: { txId: `0.0.1@${paid.length}.0` } }),
      out: () => {},
    });
    const posted = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
    return { scout: paid.find((p) => p.mandate === "Scout-1"), posted };
  };
  const proven = await run({ board: history(Array(9).fill(1)) });
  assert.deepEqual(proven.scout.ceiling, { maxPerTx: 100_000_000n, dailyCap: 250_000_000n }, "Proven: half of 2 and 5 HBAR");
  const fell = await run({ board: history([1, 1, 1, 1, 0.2]), scout: { ok: false, paused: { maxPerTx: "20000000", dailyCap: "100000000" } } });
  assert.deepEqual(fell.scout.ceiling, { maxPerTx: 5_000_000n, dailyCap: 25_000_000n }, "a recent failure: back to half of Probation");
  const paused = fell.posted.find((m) => m.action === "paused");
  assert.deepEqual([paused.manager, paused.agent, paused.mandate.maxPerTx, paused.cap.maxPerTx], ["Worker-Claude", "Scout-1", "20000000", "5000000"]);
  assert.ok(!fell.posted.some((m) => m.action === "second-opinion"));
  const blind = await run({ board: new Error("mirror down") });
  assert.equal(blind.scout, undefined, "no leash known: nothing paid through the hire");
});

test("the manager's budget at Agent Accounts follows its level, signed with its own key: refilled when low, cut when it fails", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  saveWorkerFields(home, "Worker-Claude", { accountId: "0.0.9001", keyFile: "/k/claude.der" });
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const bad = '{"hbar":"1","tokens":[]}';
  const cfg = {
    ...config,
    workers: [{ ...config.workers[0], payout: null }],
    company: { budget: { manager: "Worker-Claude", for: "Scout-1", minBalanceHbar: "2", maxRefillsPerDay: 1 } },
  };
  const NOW = 1796319446797; // 3 Dec 2026, UTC
  const history = (scores) =>
    scores.flatMap((sc, i) => [
      { sequence: 2 * i + 1, at: `${i}.0`, payer: config.operator, msg: { v: 1, type: "task", id: `t${i}`, workers: ["Worker-Claude"] } },
      { sequence: 2 * i + 2, at: `${i}.1`, payer: config.operator, msg: { v: 1, type: "score", task: `t${i}`, agent: "Worker-Claude", score: sc, passed: sc >= 0.9 } },
    ]);
  const refilledToday = { sequence: 999, at: "1796319000.0", payer: config.operator, msg: { v: 1, type: "company", manager: "Worker-Claude", action: "budget", verdict: "refill", tinybars: "250000000" } };
  const run = async ({ answer = good, left, balance = 1_000_000_000, board = history(Array(9).fill(1)), auto = true }) => {
    const approved = [];
    const lines = [];
    const sdk = fakeSdk();
    const fetchImpl = async (u) => {
      if (u.includes("/api/v1/balances")) return json({ balances: [TRUTH_ROW] });
      if (u.includes("/allowances/crypto")) return json({ allowances: [{ owner: "0.0.9001", spender: "0.0.11426068", amount: left, amount_granted: 100_000_000 }] });
      if (u.endsWith("/api/v1/accounts/0.0.9001")) return json({ account: "0.0.9001", balance: { balance } });
      return json({});
    };
    await round({
      config: cfg, env: creds(["hedera-key", "anthropic-key"]), home, sdk, fetchImpl, auto, retryDelayMs: 0, now: () => NOW,
      confirm: async () => "y",
      runWorkerImpl: async () => ({ text: answer, usage: null }),
      readBoardImpl: async () => board,
      readKey: (file) => (file === "/k/claude.der" ? "der-secret-claude" : "?"),
      payImpl: async () => ({ ok: true, result: { txId: "0.0.1@1.1" } }),
      approveImpl: async (a) => (approved.push(a), { txId: "0.0.9001@1796319500.000000001", status: "SUCCESS" }),
      out: (l) => lines.push(l),
    });
    const posted = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
    return { approved, budget: posted.find((m) => m.action === "budget"), text: lines.join("\n") };
  };

  // Proven, 0.30 HBAR left: refilled to 2.5 HBAR (half of its 5 HBAR a day), from its own account, on the board
  const proven = await run({ left: 30_000_000 });
  assert.deepEqual(proven.approved.map((a) => [a.accountId, a.keyDer, a.spender, a.tinybars]), [["0.0.9001", "der-secret-claude", "0.0.11426068", 250_000_000n]]);
  const b = proven.budget;
  assert.deepEqual([b.manager, b.verdict, b.agent, b.tinybars, b.before, b.cap.level, b.txId], ["Worker-Claude", "refill", "Scout-1", "250000000", "30000000", "Proven", "0.0.9001@1796319500.000000001"]);
  assert.equal(b.confirmed.status, "SUCCESS");
  // it fails this round: Probation, and the budget is cut at once to 0.25 HBAR
  const fell = await run({ answer: bad, left: 240_000_000 });
  assert.deepEqual(fell.approved.map((a) => a.tinybars), [25_000_000n]);
  assert.deepEqual([fell.budget.verdict, fell.budget.cap.level], ["cut", "Probation"]);
  // enough left: nothing signed, no fee
  const kept = await run({ left: 200_000_000 });
  assert.deepEqual([kept.approved.length, kept.budget], [0, undefined]);
  // too little HBAR for the fee: nothing signed
  const poor = await run({ left: 30_000_000, balance: 150_000_000 });
  assert.equal(poor.approved.length, 0);
  assert.match(poor.text, /under 2 HBAR: no fee spent/);
  // refills per day are limited (1 here); a cut is never held back
  const again = await run({ left: 30_000_000, board: [...history(Array(9).fill(1)), refilledToday] });
  assert.equal(again.approved.length, 0);
  assert.match(again.text, /already refilled 1 time\(s\) today/);
  const cutAnyway = await run({ answer: bad, left: 240_000_000, board: [...history(Array(9).fill(1)), refilledToday] });
  assert.deepEqual(cutAnyway.approved.map((a) => a.tinybars), [25_000_000n]);
  // only in --auto: a round run by hand leaves the budget alone
  const byHand = await run({ left: 30_000_000, auto: false });
  assert.equal(byHand.approved.length, 0);
});

test("the budget closes by itself unless re-earned: a passed round schedules or moves its expiry, the board pays", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  saveWorkerFields(home, "Worker-Claude", { accountId: "0.0.9001", keyFile: "/k/claude.der" });
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const bad = '{"hbar":"1","tokens":[]}';
  const cfg = {
    ...config,
    workers: [{ ...config.workers[0], payout: null }],
    company: { budget: { manager: "Worker-Claude", for: "Scout-1", minBalanceHbar: "2", maxRefillsPerDay: 3, expiry: { hours: 6, renewUnderHours: 3 } } },
  };
  const NOW = 1796319446797;
  const SEC = Math.floor(NOW / 1000);
  const history = (scores) =>
    scores.flatMap((sc, i) => [
      { sequence: 2 * i + 1, at: `${i}.0`, payer: config.operator, msg: { v: 1, type: "task", id: `t${i}`, workers: ["Worker-Claude"] } },
      { sequence: 2 * i + 2, at: `${i}.1`, payer: config.operator, msg: { v: 1, type: "score", task: `t${i}`, agent: "Worker-Claude", score: sc, passed: sc >= 0.9 } },
    ]);
  const expiryIn = (h) => ({ sequence: 998, at: "1796319000.0", payer: config.operator, msg: { v: 1, type: "company", manager: "Worker-Claude", action: "expiry", verdict: "schedule", scheduleId: "0.0.5000", expiresAt: String(SEC + h * 3600) } });
  const run = async ({ answer = good, left = 220_000_000, board = history(Array(9).fill(1)), removeFails = false }) => {
    const created = [];
    const removed = [];
    const approved = [];
    const lines = [];
    const sdk = fakeSdk();
    const fetchImpl = async (u) => {
      if (u.includes("/api/v1/balances")) return json({ balances: [TRUTH_ROW] });
      if (u.includes("/allowances/crypto")) return json({ allowances: left ? [{ owner: "0.0.9001", spender: "0.0.11426068", amount: left, amount_granted: 250_000_000 }] : [] });
      if (u.endsWith("/api/v1/accounts/0.0.9001")) return json({ account: "0.0.9001", balance: { balance: 1_000_000_000 } });
      return json({});
    };
    await round({
      config: cfg, env: creds(["hedera-key", "anthropic-key"]), home, sdk, fetchImpl, auto: true, retryDelayMs: 0, now: () => NOW,
      runWorkerImpl: async () => ({ text: answer, usage: null }),
      readBoardImpl: async () => board,
      readKey: (file) => (file === "/k/claude.der" ? "der-secret-claude" : "?"),
      payImpl: async () => ({ ok: true, result: { txId: "0.0.1@1.1" } }),
      approveImpl: async (a) => (approved.push(a), { txId: "0.0.9001@1796319500.000000001", status: "SUCCESS" }),
      expiryImpl: {
        create: async (a) => (created.push(a), { scheduleId: "0.0.6000", txId: "0.0.11696126@1796319501.000000002", status: "SUCCESS", signed: { manager: true, board: true } }),
        remove: async (id) => { if (removeFails) throw new Error("SCHEDULE_PENDING_EXPIRATION"); removed.push(id); return { gone: true, status: "SUCCESS" }; },
      },
      out: (l) => lines.push(l),
    });
    const posted = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
    return { created, removed, approved, expiry: posted.find((m) => m.action === "expiry"), text: lines.join("\n") };
  };

  // first passed round with a budget and no expiry: one 6 hours ahead, signed by the manager's key, on the board
  const first = await run({});
  assert.deepEqual(first.created.map((a) => [a.owner, a.ownerKeyDer, a.spender, a.expiresAt]), [["0.0.9001", "der-secret-claude", "0.0.11426068", (SEC + 6 * 3600) * 1000]]);
  const e = first.expiry;
  assert.deepEqual([e.manager, e.verdict, e.agent, e.scheduleId, e.expiresAt, e.hours, e.confirmed.status], ["Worker-Claude", "schedule", "Scout-1", "0.0.6000", String(SEC + 6 * 3600), 6, "SUCCESS"]);
  assert.match(first.text, /it closes on its own at .* UTC unless re-earned · schedule 0\.0\.6000/);
  // 4 hours left: nothing to do
  const calm = await run({ board: [...history(Array(9).fill(1)), expiryIn(4)] });
  assert.deepEqual([calm.created.length, calm.expiry], [0, undefined]);
  // 2 hours left and passed: re-earned, the old one deleted
  const renew = await run({ board: [...history(Array(9).fill(1)), expiryIn(2)] });
  assert.deepEqual([renew.created.length, renew.removed, renew.expiry.verdict, renew.expiry.replaces, renew.expiry.deleted], [1, ["0.0.5000"], "renew", "0.0.5000", "SUCCESS"]);
  // the old one could not be deleted: it closes the budget earlier, and that is said
  const stuck = await run({ board: [...history(Array(9).fill(1)), expiryIn(2)], removeFails: true });
  assert.equal(stuck.expiry.deleted, null);
  assert.match(stuck.text, /not deleted .* the safe side/);
  // a failed round: cut at once, and the expiry is not moved
  const failed = await run({ answer: bad, board: [...history(Array(9).fill(1)), expiryIn(2)] });
  assert.deepEqual([failed.approved.map((a) => a.tinybars), failed.created.length], [[25_000_000n], 0]);
  assert.match(failed.text, /not renewed in a round it did not pass: it closes in 2 h/);
  // a budget with no deadline (none on the board) and a failed round: cut at once, and it gets a deadline anyway
  const bare = await run({ answer: bad });
  assert.deepEqual([bare.approved.map((a) => a.tinybars), bare.created.length, bare.expiry.verdict, bare.expiry.replaces], [[25_000_000n], 1, "schedule", undefined]);
  // after it closed (0 left), a failed round does not refill it
  const closed = await run({ answer: bad, left: 0, board: [...history(Array(9).fill(1)), expiryIn(-1)] });
  assert.deepEqual([closed.approved.length, closed.created.length], [0, 0]);
  assert.match(closed.text, /no refill in a round it did not pass/);
  // a passed round after it closed: refilled and a fresh expiry, nothing to delete
  const back = await run({ left: 0, board: [...history(Array(9).fill(1)), expiryIn(-1)] });
  assert.deepEqual([back.approved.map((a) => a.tinybars), back.expiry.verdict, back.removed.length], [[250_000_000n], "schedule", 0]);
});

test("the round remembers each mandate's agent key and passes it to the next payment", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const fetchImpl = async (u) => (u.includes("/api/v1/balances") ? json({ balances: [TRUTH_ROW] }) : json({}));
  const good = '{"hbar":"1234","tokens":[{"token_id":"0.0.10754526","balance":"500"}]}';
  const cfg = { ...config, workers: [config.workers[0]] };
  const run = async () => {
    const hints = [];
    await round({
      config: cfg, env: creds(["hedera-key", "anthropic-key"]), home, sdk: fakeSdk(), fetchImpl, auto: true, retryDelayMs: 0,
      runWorkerImpl: async () => ({ text: good, usage: null }),
      payImpl: async (a) => (hints.push(a.keyHint), { ok: true, result: { txId: "0.0.1@1.1" }, plan: { did: "0x02" + "ab".repeat(32), source: "0.0.1", destination: "0.0.9001", tinybars: "10000000" } }),
      out: () => {},
    });
    return hints;
  };
  assert.deepEqual(await run(), [null], "first time: no hint");
  assert.deepEqual(await run(), ["0x02" + "ab".repeat(32)], "next round: the key that mandate used");
  const file = JSON.parse(fs.readFileSync(path.join(home, ".h10x", "mandate-keys.json"), "utf8"));
  assert.deepEqual(file, { "Verifier-A": "0x02" + "ab".repeat(32) });
});

test("workers retry a busy provider (429/5xx) and give up on other errors", async () => {
  let calls = 0;
  const replies = [
    new Response('{"error":"busy"}', { status: 503 }),
    new Response('{"error":"slow down"}', { status: 429 }),
    json({ content: [{ type: "text", text: '{"hbar":"1","tokens":[]}' }], usage: { input_tokens: 1, output_tokens: 1 } }),
  ];
  const r = await runClaude({ key: "k", model: "m", system: "s", prompt: "p", tool: async () => "", retryDelays: [1, 1], fetchImpl: async () => (calls++, replies.shift()) });
  assert.equal(calls, 3);
  assert.equal(r.text, '{"hbar":"1","tokens":[]}');
  await assert.rejects(
    runGemini({ key: "k", model: "m", system: "s", prompt: "p", tool: async () => "", retryDelays: [1, 1], fetchImpl: async () => new Response("{}", { status: 503 }) }),
    /Gemini HTTP 503/,
  );
  let badCalls = 0;
  await assert.rejects(
    runClaude({ key: "k", model: "m", system: "s", prompt: "p", tool: async () => "", retryDelays: [1, 1], fetchImpl: async () => (badCalls++, new Response("{}", { status: 401 })) }),
    /Anthropic HTTP 401/,
  );
  assert.equal(badCalls, 1, "no retries for a wrong key");
});

import { retire } from "../agents/tools/team.mjs";

test("retire: only a worker listed as retired and no longer active; said on the board", async () => {
  const sdk = fakeSdk();
  const cfg = { ...config, workers: [config.workers[0]], retired: [{ name: "Worker-Gemini", reason: "too often unavailable" }] };
  await retire({ name: "Worker-Gemini", config: cfg, env: creds(["hedera-key"]), sdk, out: () => {} });
  const msg = JSON.parse(sdk.sent.find((s) => s.kind === "submit").message);
  assert.deepEqual([msg.type, msg.name, msg.status, msg.reason], ["agent", "Worker-Gemini", "retired", "too often unavailable"]);
  await assert.rejects(retire({ name: "Worker-Claude", config: cfg, env: creds(["hedera-key"]), sdk: fakeSdk() }), /not in the retired list/);
  await assert.rejects(retire({ name: "Worker-Gemini", config: { ...cfg, workers: config.workers }, env: creds(["hedera-key"]), sdk: fakeSdk() }), /still an active worker/);
});
