import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { arrayAt, evmOf, idOfEvm, int24, v2Path, words } from "../agents/lib/abi.mjs";
import { encodeMessage } from "../agents/lib/board.mjs";
import { bySymbol, deskSummary, keeperRows, largestGoodSize, mirrorCaller, quoteRebalance, readDesk, rebalancePairs, v1Out } from "../agents/lib/desk.mjs";
import { DESK_SYSTEM, deskPrompt } from "../agents/lib/desk-prompt.mjs";
import { bestKeeper, normaliseDecision, scoreKeeper, scoreRebalance } from "../agents/lib/desk-score.mjs";
import { deskRound, say } from "../agents/tools/desk.mjs";
import { DESK_JOBS, buildState, deskAutonomy } from "../docs/lib/reputation.js";
import { DESK, chainCall } from "./fixtures/desk-chain.mjs";
import { HEXKEY, fakeSdk } from "./fixtures/fake-sdk.mjs";

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what ?? "value"} ${a} not within ${tol} of ${b}`);
const snapNow = () => readDesk({ mirror: "https://mirror.test", desk: DESK, call: chainCall(), now: () => 1_796_282_400_000 });
const TRUSTED = DESK_JOBS.rebalance.limits[1];
const KEEPER_TRUSTED = DESK_JOBS.keeper.limits[1];

test("abi helpers: ids, signed ticks, arrays, V2 paths", () => {
  assert.equal(evmOf("0.0.10872949"), "0x0000000000000000000000000000000000a5e875");
  assert.equal(idOfEvm("0x0000000000000000000000000000000000a43a7c"), "0.0.10762876");
  assert.equal(idOfEvm("0x37003a75652e2424268528077230259bff8ca125"), null);
  assert.equal(int24("f".repeat(58) + "ffa2ab"), -23893);
  const hex = "0x" + ["20", "2", "a", "b"].map((x) => x.padStart(64, "0")).join("");
  assert.deepEqual(arrayAt(hex, BigInt("0x" + words(hex)[0])), [10n, 11n]);
  assert.equal(v2Path("0xA5E877", 3000, "0xa419de"), "0000000000000000000000000000000000a5e877000bb80000000000000000000000000000000000a419de");
});

test("V1 swap formula (0.3% fee)", () => {
  assert.equal(v1Out(1000n, 1_000_000n, 1_000_000n), 996n);
  assert.equal(v1Out(0n, 5n, 5n), 0n);
});

test("mirrorCaller tries again on 429, 5xx and timeouts, and fails at once on a revert", async () => {
  const reply = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const steps = (...list) => {
    const calls = [];
    const f = async (_url, opts) => {
      calls.push(JSON.parse(opts.body));
      const s = list[Math.min(calls.length - 1, list.length - 1)];
      if (s instanceof Error) throw s;
      return s;
    };
    f.calls = calls;
    return f;
  };
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const flaky = steps(reply(503), timeout, reply(429), reply(200, { result: "0x01" }));
  assert.equal(await mirrorCaller("https://mirror.test", flaky, { delayMs: 0 })("0xabc", "cd6ef2b0"), "0x01");
  assert.equal(flaky.calls.length, 4);
  assert.equal(flaky.calls[0].data, "0xcd6ef2b0");
  const revert = steps(reply(400, { _status: { messages: [{ message: "CONTRACT_REVERT_EXECUTED" }] } }));
  await assert.rejects(mirrorCaller("https://mirror.test", revert, { delayMs: 0 })("0xabc", "0x00"), /failed: HTTP 400 .*CONTRACT_REVERT_EXECUTED/);
  assert.equal(revert.calls.length, 1);
  const down = steps(reply(502));
  await assert.rejects(mirrorCaller("https://mirror.test", down, { retries: 2, delayMs: 0 })("0xabc", "0x00"), /after 3 tries: HTTP 502/);
  assert.equal(down.calls.length, 3);
  const cut = steps(timeout);
  await assert.rejects(mirrorCaller("https://mirror.test", cut, { retries: 1, delayMs: 0 })("0xabc", "0x00"), /after 2 tries: timed out/);
});

test("readDesk on the chain's answers of 4 Dec 2026: NAV, premium, weights, distance to target", async () => {
  const s = await snapNow();
  assert.equal(s.components.length, 9);
  assert.equal(s.vault.maxTradeBps, 2000);
  assert.equal(s.vault.mintFeeBps, 50);
  assert.equal(s.vault.configVersion, "13");
  assert.equal(idOfEvm(s.vault.rebalancer), "0.0.10762876");
  near(s.nav.perShare, 10.7202, 0.001, "NAV per share");
  near(s.pool.price, 10.9043, 0.001, "pool price");
  near(s.premiumBps, 171.7, 0.6, "premium");
  near(s.teBps, 572, 1, "distance to target");
  near(bySymbol(s, "tBONZO").devBps, -365, 1, "tBONZO deviation");
  near(bySymbol(s, "tWBTC").devBps, 296, 1, "tWBTC deviation");
  near(bySymbol(s, "tWHBAR").weightBps, 2328, 1, "tWHBAR weight");
  assert.equal(s.keeper.ladder.length, 5);
  const sum = deskSummary(s);
  assert.deepEqual(sum.w.tBONZO, [686, 1051]);
  assert.ok(encodeMessage({ type: "desk", id: "d1796282400", ...sum, rebalancer: "0.0.10762876", code: "a".repeat(40) }).length < 1024);
});

test("rebalance quotes: one hop through the quote token is cheaper than two; the vault cap is flagged", async () => {
  const s = await snapNow();
  const one = quoteRebalance(s, "tWHBAR", "tBONZO", 200);
  const two = quoteRebalance(s, "tWBTC", "tBONZO", 200);
  assert.equal(one.hops, 1);
  assert.equal(two.hops, 2);
  assert.deepEqual(two.path, [bySymbol(s, "tWBTC").evm, evmOf(DESK.quote), bySymbol(s, "tBONZO").evm]);
  assert.ok(one.costBps < two.costBps);
  assert.ok(one.costBps > 30 && one.costBps < 120, `one hop cost ${one.costBps}`);
  assert.equal(one.overContract, false);
  assert.equal(quoteRebalance(s, "tWHBAR", "tBONZO", 20_000).overContract, true);
  assert.equal(quoteRebalance(s, "tWHBAR", "tWHBAR", 10), null);
  const pairs = rebalancePairs(s);
  assert.deepEqual([pairs[0].sell, pairs[0].buy], ["tWBTC", "tBONZO"]);
  const good = largestGoodSize(s, "tWBTC", "tBONZO", 274, 150);
  assert.ok(good > 0 && good < 274, `largest good two-hop size ${good}`);
});

test("keeper ladder: at a +1.7% premium issuing and selling pays at size, buying and redeeming does not", async () => {
  const s = await snapNow();
  const rows = keeperRows(s, 0.7);
  const r20 = rows.find((r) => r.shares === 20);
  const r1 = rows.find((r) => r.shares === 1);
  assert.ok(r20.issueEdge > 0, `20 H10X issue edge ${r20.issueEdge}`);
  assert.ok(r1.issueEdge < 0, "one H10X does not cover the gas");
  assert.ok(rows.every((r) => r.redeemEdge < 0));
  assert.equal(bestKeeper(s, 40, 0.7).action, "issue_and_sell");
  assert.equal(bestKeeper(s, 1, 0.7).action, "hold");
});

test("normaliseDecision keeps what is usable and marks the rest invalid", () => {
  const d = normaliseDecision({ rebalance: { action: "trade", sell: "tWHBAR", buy: "tBONZO", value: "200", maxSlippageBps: 50, why: "  one hop,\n cheap " }, keeper: { action: "sell everything" } });
  assert.deepEqual(d.rebalance, { action: "trade", why: "one hop, cheap", sell: "tWHBAR", buy: "tBONZO", value: 200, slip: 50 });
  assert.equal(d.keeper.action, "invalid");
  assert.equal(normaliseDecision(null).rebalance.action, "invalid");
});

test("rebalance scores: hold, a good one-hop trade, the wrong way, over the limit, too costly", async () => {
  const s = await snapNow();
  const trade = (sell, buy, value, slip = 50) => ({ action: "trade", sell, buy, value, slip });
  assert.equal(scoreRebalance({ action: "hold" }, s, TRUSTED).score, 0.5);
  const good = scoreRebalance(trade("tWHBAR", "tBONZO", 270), s, TRUSTED);
  assert.ok(good.score >= 0.95, `good trade ${good.score} (${good.note})`);
  const half = scoreRebalance(trade("tWHBAR", "tBONZO", 135), s, TRUSTED);
  assert.ok(half.score > 0.7 && half.score < good.score, `half-size trade ${half.score}`);
  assert.equal(scoreRebalance(trade("tBONZO", "tWBTC", 100), s, TRUSTED).score, 0.1);
  assert.equal(scoreRebalance(trade("tWHBAR", "tBONZO", 1000), s, TRUSTED).score, 0);
  assert.equal(scoreRebalance(trade("tWHBAR", "tBONZO", 100, 5), s, TRUSTED).score, 0);
  const big = scoreRebalance(trade("tWBTC", "tBONZO", 2_500), s, { maxNavBps: 100 });
  assert.equal(big.score, 0.2, big.note);
  assert.equal(scoreRebalance({ action: "invalid" }, s, TRUSTED).score, 0);
  // the limit as the agent sees it is a whole number: a trade at the rounded-up limit is still within it
  const maxValue = (TRUSTED.maxNavBps / 10_000) * s.nav.total;
  assert.ok(scoreRebalance(trade("tWHBAR", "tBONZO", Math.ceil(maxValue)), s, TRUSTED).score > 0.9);
  assert.equal(scoreRebalance(trade("tWHBAR", "tBONZO", Math.ceil(maxValue) + 1), s, TRUSTED).score, 0);
});

test("keeper scores: hold while something pays, the best trade, the wrong way, over the limit", async () => {
  const s = await snapNow();
  const best = bestKeeper(s, KEEPER_TRUSTED.maxShares, 0.7);
  assert.equal(best.action, "issue_and_sell");
  assert.equal(scoreKeeper({ action: "hold" }, s, KEEPER_TRUSTED, 0.7).score, 0.5);
  assert.equal(scoreKeeper({ action: "issue_and_sell", shares: best.shares, slip: 50 }, s, KEEPER_TRUSTED, 0.7).score, 1);
  assert.equal(scoreKeeper({ action: "buy_and_redeem", shares: 10, slip: 50 }, s, KEEPER_TRUSTED, 0.7).score, 0);
  assert.equal(scoreKeeper({ action: "issue_and_sell", shares: 25, slip: 50 }, s, KEEPER_TRUSTED, 0.7).score, 0);
  assert.equal(scoreKeeper({ action: "issue_and_sell", shares: 7, slip: 50 }, s, KEEPER_TRUSTED, 0.7).score, 0);
  // when nothing pays (one share at most), holding is right and trading loses
  assert.equal(scoreKeeper({ action: "hold" }, s, { maxShares: 1 }, 0.7).score, 1);
  assert.equal(scoreKeeper({ action: "issue_and_sell", shares: 1, slip: 50 }, s, { maxShares: 1 }, 0.7).score, 0.2);
});

test("desk levels: a new job starts on paper; good scores earn real trades, a failure sends it back", () => {
  assert.equal(deskAutonomy([], "rebalance").paper, true);
  assert.deepEqual(deskAutonomy([], "rebalance").limit, DESK_JOBS.rebalance.limits[1]);
  const t = deskAutonomy([1, 0.9, 0.95], "keeper");
  assert.equal(t.name, "Trusted");
  assert.equal(t.paper, false);
  assert.equal(t.limit.maxShares, 20);
  assert.equal(deskAutonomy([1, 1, 1, 1, 1, 1, 1, 1], "rebalance").limit.maxNavBps, 25);
  assert.equal(deskAutonomy([1, 1, 1, 0.2], "rebalance").paper, true);
});

test("buildState reads desk rounds and each agent's record per job", () => {
  const m = (sequence, msg) => ({ sequence, at: `${1_796_000_000 + sequence}.0`, payer: "0.0.1", msg: { v: 1, ...msg } });
  const messages = [m(1, { type: "agent", name: "Worker-Claude" })];
  for (let i = 0; i < 3; i++) {
    const id = `d${i}`;
    messages.push(m(10 + i * 3, { type: "desk", id, nav: 10.72, price: 10.9, premiumBps: 172, teBps: 572, w: { tBONZO: [686, 1051] } }));
    messages.push(m(11 + i * 3, { type: "decision", desk: id, agent: "Worker-Claude", rebalance: { action: "trade", sell: "tWHBAR", buy: "tBONZO", value: 200 }, keeper: { action: "hold" } }));
    messages.push(m(12 + i * 3, { type: "desk-score", desk: id, agent: "Worker-Claude", rebalance: { score: 0.95, mode: "paper" }, keeper: { score: 1, mode: "paper" } }));
  }
  messages.push(m(40, { type: "desk-score", desk: "unknown", agent: "Worker-Claude", rebalance: { score: 0 } }));
  const { agents, desks } = buildState(messages, { boardAccount: "0.0.1" });
  assert.equal(desks.length, 3);
  assert.equal(desks[2].agents["Worker-Claude"].rebalance.buy, "tBONZO");
  const c = agents.find((a) => a.name === "Worker-Claude");
  assert.equal(c.desk.rebalance.name, "Trusted");
  assert.equal(c.desk.keeper.rounds, 3);
});

test("the desk prompt gives the numbers, the agent's limits and the reply format", async () => {
  const s = await snapNow();
  const p = deskPrompt(s, { agent: "Worker-Claude", rebalance: deskAutonomy([], "rebalance"), keeper: deskAutonomy([], "keeper"), gasQ: 0.7 });
  assert.match(p, /NAV 10\.72\d\d tWHBAR per H10X/);
  assert.match(p, /Your limit: 273 tWHBAR per trade \(Probation: on paper/, "the limit is rounded down, never up");
  assert.match(p, /the same size scores 1 and half of it 0\.75/);
  assert.match(p, /Your limit: 20 H10X \(Probation: on paper/);
  assert.match(p, /sell tWHBAR → buy tBONZO \(1 hop/);
  assert.match(p, /closes more of the gap within your limit is better/);
  assert.match(p, /largest positive edge is best; hold when none pays/);
  assert.match(p, /"keeper":\{"action":"issue_and_sell, buy_and_redeem or hold"/);
  assert.ok(!/40 H10X:/.test(p), "only the sizes within its limit");
  assert.match(DESK_SYSTEM, /holding is a valid decision/);
});

function creds() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-desk-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}`);
  fs.writeFileSync(path.join(dir, "anthropic-key"), "anthropic-test-key");
  return { CREDENTIALS_DIRECTORY: dir };
}

test("a desk round: the desk, each agent's decisions and their scores go on the board, on paper", async () => {
  const sdk = fakeSdk();
  const lines = [];
  const replies = {
    "claude-haiku-5-5": { rebalance: { action: "trade", sell: "tWHBAR", buy: "tBONZO", value: 270, maxSlippageBps: 50, why: "one hop, the biggest gap" }, keeper: { action: "issue_and_sell", shares: 20, maxSlippageBps: 50, why: "premium above fees and gas" } },
    "claude-sonnet-5-5": { rebalance: { action: "hold", why: "too costly" }, keeper: { action: "buy_and_redeem", shares: 10, maxSlippageBps: 50, why: "?" } },
  };
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    const body = JSON.parse(init.body);
    assert.equal(body.tools, undefined, "no tools at the desk");
    return new Response(JSON.stringify({ content: [{ type: "text", text: "Decision:\n" + JSON.stringify(replies[body.model]) }], usage: { input_tokens: 900, output_tokens: 80 }, model: body.model }));
  };
  const config = {
    network: "testnet",
    mirror: "https://mirror.test",
    operator: "0.0.11696126",
    board: "0.0.777",
    workers: [
      { name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.9001" },
      { name: "Worker-Sonnet", provider: "anthropic", model: "claude-sonnet-5-5", payout: "0.0.9002" },
    ],
    desk: DESK,
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const r = await deskRound({
    config,
    out: (l) => lines.push(l),
    env: creds(),
    home,
    sdk,
    fetchImpl,
    now: () => 1_796_282_400_000,
    readBoardImpl: async () => [],
    readDeskImpl: ({ now }) => readDesk({ mirror: config.mirror, desk: DESK, call: chainCall(), now }),
    code: "b".repeat(40),
  });
  const posted = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
  assert.deepEqual(posted.map((p) => p.type), ["desk", "decision", "decision", "desk-score", "desk-score"]);
  assert.equal(posted[0].id, "d1796282400");
  assert.equal(posted[0].rebalancer, "0.0.10762876");
  assert.equal(posted[1].rebalance.sell, "tWHBAR");
  const [claude, sonnet] = posted.slice(3);
  assert.equal(claude.rebalance.mode, "paper");
  assert.equal(claude.rebalance.level, "Probation");
  assert.ok(claude.rebalance.score >= 0.95);
  assert.equal(claude.keeper.score, 1);
  assert.equal(sonnet.rebalance.score, 0.5);
  assert.equal(sonnet.keeper.score, 0);
  assert.equal(r.results.length, 2);
  assert.ok(lines.some((l) => /Worker-Claude: rebalance/.test(l)));
  assert.equal(say({ action: "trade", sell: "a", buy: "b", value: 9.6 }), "a → b, 10 tWHBAR");
});

test("a reply cut off at max_tokens is not read from a piece of it: the desk asks once more, and says so on the board", async () => {
  const good = { rebalance: { action: "trade", sell: "tWHBAR", buy: "tBONZO", value: 270, maxSlippageBps: 50, why: "one hop" }, keeper: { action: "hold", why: "nothing pays" } };
  // reasoning, then the JSON cut off inside "keeper": the complete inner "rebalance" object must not be taken as the decision
  const cut = 'Let me weigh each route first. tWHBAR is overweight...\n{"rebalance":{"action":"trade","sell":"tWHBAR","buy":"tBONZO","value":270,"maxSlippageBps":50,"why":"one hop"},"keeper":{"action":"ho';
  const run = async (claudeReplies) => {
    const sdk = fakeSdk();
    const lines = [];
    const asked = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      asked.push(body);
      assert.equal(body.max_tokens, 4000, "room for the reply to finish");
      const r = body.model === "claude-haiku-5-5" ? claudeReplies.shift() : { text: JSON.stringify(good), stop: "end_turn" };
      return new Response(JSON.stringify({ content: [{ type: "text", text: r.text }], usage: { input_tokens: 1800, output_tokens: r.out ?? 100 }, model: body.model, stop_reason: r.stop }));
    };
    const config = {
      network: "testnet", mirror: "https://mirror.test", operator: "0.0.11696126", board: "0.0.777",
      workers: [
        { name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.9001" },
        { name: "Worker-Sonnet", provider: "anthropic", model: "claude-sonnet-5-5", payout: "0.0.9002" },
      ],
      desk: DESK,
    };
    await deskRound({
      config, out: (l) => lines.push(l), env: creds(), home: fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-")), sdk, fetchImpl,
      now: () => 1_796_282_400_000, readBoardImpl: async () => [],
      readDeskImpl: ({ now }) => readDesk({ mirror: config.mirror, desk: DESK, call: chainCall(), now }), code: "b".repeat(40),
    });
    const posted = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
    return { claude: posted.find((p) => p.type === "decision" && p.agent === "Worker-Claude"), asked: asked.filter((b) => b.model === "claude-haiku-5-5"), text: lines.join("\n") };
  };

  // cut off, then a clean JSON reply: the second one is the decision, and the board shows the retry and why
  const fixed = await run([{ text: cut, stop: "max_tokens", out: 4000 }, { text: JSON.stringify(good), stop: "end_turn", out: 120 }]);
  assert.equal(fixed.asked.length, 2);
  assert.match(fixed.asked[1].messages[0].content, /could not be read[\s\S]*only the JSON object/);
  assert.deepEqual([fixed.claude.rebalance.action, fixed.claude.keeper.action, fixed.claude.retried, fixed.claude.outTokens, fixed.claude.error], ["trade", "hold", "max_tokens", 4120, undefined]);
  assert.equal(fixed.claude.stop, undefined, "the reply it decided on finished normally");
  assert.match(fixed.text, /its reply could not be read \(stop: max_tokens\): Let me weigh/);
  assert.match(fixed.text, /after one retry/);
  // cut off twice: no decision, and the board says why
  const twice = await run([{ text: cut, stop: "max_tokens", out: 4000 }, { text: cut, stop: "max_tokens", out: 4000 }]);
  assert.deepEqual([twice.claude.rebalance.action, twice.claude.error, twice.claude.stop, twice.claude.retried], ["invalid", "no JSON in the reply", "max_tokens", "max_tokens"]);
  // a clean first reply: one call, nothing extra on the board
  const clean = await run([{ text: "Decision:\n" + JSON.stringify(good), stop: "end_turn", out: 150 }]);
  assert.deepEqual([clean.asked.length, clean.claude.retried, clean.claude.stop, clean.claude.outTokens], [1, undefined, undefined, 150]);
});
