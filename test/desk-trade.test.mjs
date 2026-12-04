import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { v2Path } from "../agents/lib/abi.mjs";
import { readDesk } from "../agents/lib/desk.mjs";
import { GAS, TSEL, checkCall, encodeExactInput, encodeIssue, encodeRebalanceV1, encodeRedeem, planKeeper, planRebalance, sendCall, setupKeeper } from "../agents/lib/desk-trade.mjs";
import { deskRound, keeperReady, waitForMirror } from "../agents/tools/desk.mjs";
import { BALANCES, DESK, chainCall } from "./fixtures/desk-chain.mjs";
import { HEXKEY, fakeSdk } from "./fixtures/fake-sdk.mjs";

const CLAUDE_EVM = "0xca675426c4d3f91b880d3e9e8951f00655b2fa29";
const SONNET_EVM = "0xbd07173325813b84d9e6c16890083b47e5daf86e";
const W = "0x0000000000000000000000000000000000a419de";
const BONZO = "0x0000000000000000000000000000000000a419e6";
const H10X = "0x0000000000000000000000000000000000a5e877";
const snapWith = (opts = {}) => readDesk({ mirror: "https://mirror.test", desk: DESK, call: chainCall(opts), now: () => 1_796_282_400_000 });

test("the calldata matches what testnet accepted in simulation (rebalance, V2 swap, issue, redeem)", () => {
  // rebalanceV1 from the vault's rebalancer reached the router; exactInput returned 10.8711 tWHBAR for 1 H10X;
  // issue and redeem reached the token transfer (AMOUNT_EXCEEDS_ALLOWANCE without approvals)
  assert.equal(
    encodeRebalanceV1({ path: [W, BONZO], amountIn: 10_000_000_000n, minAmountOut: 1n, deadline: 1_900_000_000 }),
    "0x22a912c6000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000002540be400000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000713fb30000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000a419de0000000000000000000000000000000000000000000000000000000000a419e6",
  );
  assert.equal(
    encodeExactInput({ pathHex: v2Path(H10X, 3000, W), recipient: "0xd6bf01c128c3f9e6d25e733bdb8db283e01ba755", deadline: 1_900_000_000, amountIn: 100_000_000n, amountOutMinimum: 1n }),
    "0xc04b8d59000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000d6bf01c128c3f9e6d25e733bdb8db283e01ba75500000000000000000000000000000000000000000000000000000000713fb3000000000000000000000000000000000000000000000000000000000005f5e1000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000002b0000000000000000000000000000000000a5e877000bb80000000000000000000000000000000000a419de000000000000000000000000000000000000000000",
  );
  const issue = encodeIssue({ shares: 100_000_000n, maxAmountsIn: [1n, 2n], to: CLAUDE_EVM, configVersion: "13" });
  assert.ok(issue.startsWith(`0x${TSEL.issue}`));
  assert.equal(issue.length, 2 + 8 + 64 * 7);
  const redeem = encodeRedeem({ shares: 5n, minAmountsOut: [0n], to: CLAUDE_EVM, configVersion: 13 });
  assert.ok(redeem.startsWith(`0x${TSEL.redeem}${"0".repeat(63)}5${"0".repeat(62)}a0`));
});

test("a rebalance plan needs the vault's rebalancer role, stays in the limit and takes its minimum from the router's quote", async () => {
  const dec = { action: "trade", sell: "tWHBAR", buy: "tBONZO", value: 270, slip: 50 };
  const limit = { maxNavBps: 10 };
  const notMine = await planRebalance({ call: chainCall(), snap: await snapWith(), dec, limit, agentEvm: CLAUDE_EVM, nowS: 1_000 });
  assert.equal(notMine.ok, false);
  assert.match(notMine.problems.join(), /not the vault's rebalancer/);
  const snap = await snapWith({ rebalancer: CLAUDE_EVM.slice(2) });
  const r = await planRebalance({ call: chainCall({ rebalancer: CLAUDE_EVM.slice(2) }), snap, dec, limit, agentEvm: CLAUDE_EVM, nowS: 1_000 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan.path, [W, BONZO]);
  assert.equal(r.plan.contract, "0.0.10872949");
  assert.equal(r.plan.gas, GAS.rebalance);
  assert.equal(r.plan.amountIn, 27_000_000_000n);
  assert.equal(r.plan.minAmountOut, (r.plan.quoted * 9950n) / 10000n);
  assert.equal(r.plan.deadline, 1_300);
  assert.ok(r.plan.data.startsWith(`0x${TSEL.rebalanceV1}`));
  const over = await planRebalance({ call: chainCall(), snap, dec: { ...dec, value: 400 }, limit, agentEvm: CLAUDE_EVM, nowS: 1_000 });
  assert.match(over.problems.join(), /outside the limit/);
});

test("a keeper plan checks the inventory, then issues and sells (or buys and redeems) in two calls", async () => {
  const snap = await snapWith();
  const base = { call: chainCall(), snap, limit: { maxShares: 10 }, agentEvm: SONNET_EVM, quoter: "0x00000000000000000000000000000000001535b2", routerV2: "0.0.1414040", poolFee: 3000, nowS: 2_000 };
  const empty = await planKeeper({ ...base, dec: { action: "issue_and_sell", shares: 10, slip: 50 }, inventory: {} });
  assert.match(empty.problems.join(), /not enough tWHBAR, tWBTC/);
  const plenty = Object.fromEntries(snap.components.map((c, i) => [c.id, String(BALANCES[i])]));
  const issue = await planKeeper({ ...base, dec: { action: "issue_and_sell", shares: 10, slip: 50 }, inventory: plenty });
  assert.equal(issue.ok, true);
  assert.deepEqual(issue.plan.steps.map((s) => [s.what, s.contract]), [["issue", "0.0.10872949"], ["sell", "0.0.1414040"]]);
  assert.equal(issue.plan.sharesOut, 995_000_000n);
  assert.ok(issue.plan.steps[1].data.includes("0000000000000000000000000000000000a5e877000bb80000000000000000000000000000000000a419de"));
  const buy = await planKeeper({ ...base, dec: { action: "buy_and_redeem", shares: 5, slip: 50 }, inventory: { [snap.quote.id]: "100000000000" } });
  assert.deepEqual(buy.plan.steps.map((s) => s.what), ["buy", "redeem"]);
  const over = await planKeeper({ ...base, dec: { action: "issue_and_sell", shares: 25, slip: 50 }, inventory: plenty });
  assert.match(over.problems.join(), /outside the limit of 10/);
});

test("nothing outside the plan is signed", () => {
  const allowed = [{ contract: "0.0.10872949", selectors: [TSEL.rebalanceV1] }];
  assert.equal(checkCall({ contract: "0.0.10872949", data: `0x${TSEL.rebalanceV1}00` }, { allowed }).ok, true);
  assert.equal(checkCall({ contract: "0.0.10872949", data: `0x${TSEL.issue}00` }, { allowed }).ok, false);
  assert.equal(checkCall({ contract: "0.0.666", data: `0x${TSEL.rebalanceV1}00` }, { allowed }).ok, false);
});

test("sendCall signs the exact calldata from the agent's account and reads the consensus record", async () => {
  const sdk = fakeSdk();
  sdk.setRecord(() => ({ status: "SUCCESS", result: "00".repeat(31) + "2a", fee: 160_000_000 }));
  const r = await sendCall({ sdk, accountId: "0.0.9001", keyDer: "der-secret-1", step: { contract: "0.0.10872949", gas: 2_000_000, data: "0x22a912c6ab" } });
  assert.equal(r.ok, true);
  assert.equal(r.status, "SUCCESS");
  assert.equal(BigInt("0x" + r.returned), 42n);
  assert.equal(r.feeTinybars, "160000000");
  const sent = sdk.sent.find((s) => s.kind === "contract");
  assert.equal(sent.data, "22a912c6ab");
  assert.equal(sent.gas, 2_000_000);
});

test("keeper setup: associates only what is missing and approves the vault and the V2 router", async () => {
  const sdk = fakeSdk();
  const comps = ["0.0.1", "0.0.2", "0.0.3"];
  await setupKeeper({ sdk, accountId: "0.0.9002", keyDer: "der-secret-2", associateTokens: ["0.0.2", "0.0.99"], components: comps, vaultId: "0.0.10872949", routerV2Id: "0.0.1414040", quoteId: "0.0.1", h10xId: "0.0.99" });
  const assoc = sdk.sent.find((s) => s.kind === "associate");
  assert.deepEqual(assoc.tokens, ["0.0.2", "0.0.99"]);
  assert.equal(assoc.maxFee, "3000000000 tinybars", "a fee ceiling high enough for ten associations");
  const list = sdk.sent.find((s) => s.kind === "allowances").list.map(([t, , spender]) => `${t}>${spender}`);
  assert.deepEqual(list, ["0.0.1>0.0.10872949", "0.0.2>0.0.10872949", "0.0.3>0.0.10872949", "0.0.99>0.0.10872949", "0.0.99>0.0.1414040", "0.0.1>0.0.1414040"]);
  const again = fakeSdk();
  await setupKeeper({ sdk: again, accountId: "0.0.9002", keyDer: "der-secret-2", associateTokens: [], components: null, vaultId: "0.0.10872949", routerV2Id: "0.0.1414040", quoteId: "0.0.1", h10xId: "0.0.99" });
  assert.deepEqual(again.sent, [], "approvals already in place: nothing is sent (each costs about 1 HBAR)");
  const snap = await snapWith();
  const all = Object.fromEntries([...snap.components.map((c) => [`${c.id}>0.0.10872949`, "1"]), ["0.0.10872951>0.0.10872949", "1"], ["0.0.10754526>0.0.1414040", "1"], ["0.0.10872951>0.0.1414040", "1"]]);
  assert.equal(keeperReady(snap, all).ok, true);
  assert.equal(keeperReady(snap, {}).missing.length, 12);
});

// ── a full desk round with real trades ──────────────────────────────────────────────────────────────────────────
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-trade-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}`);
  fs.writeFileSync(path.join(dir, "anthropic-key"), "anthropic-test-key");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  fs.mkdirSync(path.join(home, ".h10x"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".h10x", "team.json"),
    JSON.stringify({ workers: { "Worker-Claude": { accountId: "0.0.9001", evmAddress: CLAUDE_EVM, keyFile: "/k/claude.der" }, "Worker-Sonnet": { accountId: "0.0.9002", evmAddress: SONNET_EVM, keyFile: "/k/sonnet.der" } } }),
  );
  return { env: { CREDENTIALS_DIRECTORY: dir }, home };
}

const m = (sequence, msg) => ({ sequence, at: `${1_796_200_000 + sequence * 3600}.0`, payer: "0.0.11696126", msg: { v: 1, ...msg } });
function history() {
  const out = [m(1, { type: "agent", name: "Worker-Claude" }), m(2, { type: "agent", name: "Worker-Sonnet" })];
  for (let i = 0; i < 3; i++) {
    out.push(m(10 + i * 2, { type: "desk", id: `d${i}`, nav: 10.7, price: 10.9, premiumBps: 172, teBps: 572, w: {} }));
    out.push(m(11 + i * 2, { type: "desk-score", desk: `d${i}`, agent: "Worker-Claude", rebalance: { score: 1 }, keeper: { score: 1 } }));
    out.push(m(30 + i, { type: "desk-score", desk: `d${i}`, agent: "Worker-Sonnet", rebalance: { score: 1 }, keeper: { score: 1 } }));
  }
  return out;
}

const word = (n) => BigInt(n).toString(16).padStart(64, "0");

async function runRound({ rebalancer, inventoryOk = true, stale = 0, x402 = null }) {
  const sdk = fakeSdk();
  const { env, home } = setup();
  const replies = {
    "claude-haiku-5-5": { rebalance: { action: "trade", sell: "tWHBAR", buy: "tBONZO", value: 270, maxSlippageBps: 50, why: "one hop, biggest gap" }, keeper: { action: "hold", why: "not my job today" } },
    "claude-sonnet-5-5": { rebalance: { action: "hold", why: "Claude rebalances" }, keeper: { action: "issue_and_sell", shares: 10, maxSlippageBps: 50, why: "premium covers fees and gas" } },
  };
  const snap = await snapWith();
  const prompts = [];
  const facilitatorCalls = [];
  const settledBy = new Map();
  const fetchImpl = async (url, init) => {
    if (url.startsWith("https://facilitator.test/")) {
      if (url.endsWith("/supported")) return new Response(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.9185802" } }] }));
      const body = JSON.parse(init.body);
      const tx = JSON.parse(Buffer.from(body.paymentPayload.payload.transaction, "base64").toString());
      const payer = tx.hbar.find(([, a]) => a.startsWith("-"))[0];
      facilitatorCalls.push([url.split("/").pop(), payer, body.x402Version]);
      if (url.endsWith("/verify")) return new Response(JSON.stringify(x402.valid === false ? { isValid: false, invalidReason: "invalid_exact_hedera_payload_signature_invalid" } : { isValid: true, payer }));
      const txId = `0.0.9185802@179640${settledBy.size + 1}.000000001`;
      settledBy.set(txId, payer);
      return new Response(JSON.stringify({ success: true, transaction: txId, network: "hedera:testnet", payer }));
    }
    if (url === "https://api.anthropic.com/v1/messages") {
      const body = JSON.parse(init.body);
      prompts.push(body.messages?.[0]?.content ?? "");
      return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(replies[body.model]) }], usage: { input_tokens: 900, output_tokens: 80 }, model: body.model }));
    }
    if (url.endsWith("/allowances/tokens?limit=100")) {
      const list = [...snap.components.map((c) => ({ token_id: c.id, spender: "0.0.10872949", amount: 9e15 })), { token_id: "0.0.10872951", spender: "0.0.10872949", amount: 9e15 }, { token_id: "0.0.10754526", spender: "0.0.1414040", amount: 9e15 }, { token_id: "0.0.10872951", spender: "0.0.1414040", amount: 9e15 }];
      return new Response(JSON.stringify({ allowances: list }));
    }
    if (url.endsWith("/tokens?limit=100")) {
      const tokens = inventoryOk ? snap.components.map((c, i) => ({ token_id: c.id, balance: String(BALANCES[i] / 100n) })) : [];
      return new Response(JSON.stringify({ tokens }));
    }
    if (/\/api\/v1\/accounts\/0\.0\.900[12]\?transactions=false$/.test(url)) return new Response(JSON.stringify({ balance: { balance: 2_500_000_000 } }));
    if (url.includes("/api/v1/contracts/0x8004B663")) return new Response(JSON.stringify({ contract_id: "0.0.7919998" }));
    throw new Error(`unexpected fetch ${url}`);
  };
  let reads = 0;
  // after the trades, the vault holds less tWHBAR and more tBONZO, so it is closer to its targets
  const moved = BALANCES.map((b, i) => (i === 0 ? b - 27_000_000_000n : i === 4 ? b + 560_000_000_000n : b));
  const readDeskImpl = ({ now }) => {
    reads++;
    // `stale` reads after the first trade still show the vault before it, as a lagging mirror node would
    return readDesk({ mirror: "https://mirror.test", desk: DESK, call: chainCall({ rebalancer, balances: reads > 2 + stale ? moved : BALANCES }), now });
  };
  const sentCalls = [];
  const sendCallImpl = async ({ accountId, step }) => {
    sentCalls.push({ accountId, what: step.what, contract: step.contract });
    const returned = step.what === "rebalance" ? word(5_600_000_000n * 100n) : step.what === "issue" ? word(995_000_000n) : word(10_900_000_000n);
    return { txId: `${accountId}@1796282${sentCalls.length}.0`, status: "SUCCESS", ok: true, returned, error: null, feeTinybars: "35000000" };
  };
  const feedback = [];
  const waited = [];
  const config = {
    network: "testnet",
    mirror: "https://mirror.test",
    operator: "0.0.11696126",
    board: "0.0.777",
    workers: [
      { name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.9001", agentId: "214" },
      { name: "Worker-Sonnet", provider: "anthropic", model: "claude-sonnet-5-5", payout: "0.0.9002", agentId: "220" },
    ],
    desk: {
      ...DESK, trade: true, minScoreToTrade: 0.6, dailyTrades: { rebalance: 6, keeper: 8 }, minGasHbar: { rebalance: 5, keeper: 3 },
      ...(x402 ? { x402: { enabled: true, facilitator: "https://facilitator.test", payTo: "0.0.11696126", priceTinybars: 1_000_000, maxTinybars: 2_000_000, port: 0 } } : {}),
    },
  };
  // what a consensus node shows for each x402 settlement: the agent pays the desk exactly the price
  sdk.setRecord((txId) => {
    const payer = settledBy.get(String(txId));
    if (!payer) throw new Error("RECORD_NOT_FOUND");
    return { status: "SUCCESS", transfers: [[payer, -1_000_000], ["0.0.11696126", 1_000_000], ["0.0.9185802", -90_000], ["0.0.98", 90_000]] };
  });
  const lines = [];
  const r = await deskRound({
    config,
    out: (l) => lines.push(l),
    env,
    home,
    sdk,
    fetchImpl,
    now: () => 1_796_282_400_000,
    readBoardImpl: async () => history(),
    readDeskImpl,
    callImpl: chainCall({ rebalancer }),
    sendCallImpl,
    feedbackImpl: async (a) => {
      feedback.push(a);
      return { txId: `0.0.11696126@fb${feedback.length}`, value: Math.round(a.score * 100) };
    },
    readKey: (file) => `der-secret-${file}`,
    code: "c".repeat(40),
    waitMirrorImpl: async ({ txId }) => waited.push(txId),
    sleep: async () => {},
  });
  const posted = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
  return { r, posted, sentCalls, feedback, lines, waited, prompts, facilitatorCalls };
}

test("a desk round with real trades: the rebalancer trades the vault, the keeper issues and sells, both measured", async () => {
  const { posted, sentCalls, feedback, lines } = await runRound({ rebalancer: CLAUDE_EVM.slice(2) });
  assert.deepEqual(posted.map((p) => p.type), ["desk", "decision", "decision", "trade", "desk-score", "trade", "desk-score"], lines.join("\n"));
  assert.deepEqual(sentCalls.map((c) => [c.accountId, c.what, c.contract]), [
    ["0.0.9001", "rebalance", "0.0.10872949"],
    ["0.0.9002", "issue", "0.0.10872949"],
    ["0.0.9002", "sell", "0.0.1414040"],
  ]);
  const [tradeR, claude, tradeK, sonnet] = posted.slice(3);
  assert.equal(tradeR.job, "rebalance");
  assert.equal(tradeR.confirmed, true);
  assert.equal(tradeR.sell, "tWHBAR");
  assert.ok(tradeR.after.teBps < tradeR.before.teBps);
  assert.equal(claude.rebalance.mode, "real");
  assert.ok(claude.rebalance.score >= 0.95, JSON.stringify(claude));
  assert.equal(claude.rebalance.feedbackTx, "0.0.11696126@fb1");
  assert.equal(claude.keeper.mode, "paper");
  assert.equal(claude.keeper.why, "Worker-Sonnet holds this job");
  assert.equal(tradeK.job, "keeper");
  assert.equal(tradeK.action, "issue_and_sell");
  assert.equal(typeof tradeK.edge, "number");
  assert.equal(sonnet.keeper.mode, "real");
  assert.equal(sonnet.rebalance.why, "Worker-Claude holds this job");
  assert.deepEqual(feedback.map((f) => [f.agentId, f.tag1, f.tag2]), [["214", "execution", "h10x-desk-rebalance"], ["220", "execution", "h10x-desk-keeper"]]);
});

test("without the role or the inventory, decisions stay on paper and say why", async () => {
  const { posted, sentCalls } = await runRound({ rebalancer: "a43a7c", inventoryOk: false });
  assert.deepEqual(sentCalls, []);
  const scores = posted.filter((p) => p.type === "desk-score");
  assert.equal(scores[0].rebalance.mode, "paper");
  assert.equal(scores[0].rebalance.why, "not the vault's rebalancer");
  assert.equal(scores[1].keeper.mode, "paper");
  assert.match(scores[1].keeper.why, /not enough/);
});

test("a trade is measured only once the mirror node shows it, so a late mirror cannot halve a good score", async () => {
  const { posted, waited, lines } = await runRound({ rebalancer: CLAUDE_EVM.slice(2), stale: 1 });
  assert.deepEqual(waited, ["0.0.9001@17962821.0", "0.0.9002@17962823.0"], "waits for the last call of each trade");
  const [tradeR, claude] = posted.slice(3);
  assert.ok(tradeR.after.teBps < tradeR.before.teBps, lines.join("\n"));
  assert.ok(claude.rebalance.score >= 0.95, JSON.stringify(claude));
});

test("waitForMirror: polls the contract result until the mirror node has it", async () => {
  const urls = [];
  let n = 0;
  const fetchImpl = async (url) => (urls.push(url), new Response("{}", { status: ++n < 3 ? 404 : 200 }));
  const ok = await waitForMirror({ mirror: "https://mirror.test", txId: "0.0.11718381@1796381071.860975253", fetchImpl, sleep: async () => {} });
  assert.equal(ok, true);
  assert.equal(urls.length, 3);
  assert.equal(urls[0], "https://mirror.test/api/v1/contracts/results/0.0.11718381-1796381071-860975253");
  assert.equal(await waitForMirror({ mirror: "https://mirror.test", txId: null, fetchImpl, sleep: async () => {} }), false);
});

test("with x402 on, each agent buys the desk brief from its own account before deciding, and trades on what it paid for", async () => {
  const { posted, sentCalls, prompts, facilitatorCalls, lines } = await runRound({ rebalancer: CLAUDE_EVM.slice(2), x402: {} });
  assert.deepEqual(posted.map((p) => p.type), ["desk", "purchase", "decision", "purchase", "decision", "trade", "desk-score", "trade", "desk-score"], lines.join("\n"));
  const [claudeBuy, sonnetBuy] = posted.filter((p) => p.type === "purchase");
  assert.equal(claudeBuy.agent, "Worker-Claude");
  assert.equal(claudeBuy.via, "x402");
  assert.equal(claudeBuy.tinybars, "1000000");
  assert.equal(claudeBuy.payTo, "0.0.11696126");
  assert.equal(claudeBuy.facilitator, "facilitator.test");
  assert.match(claudeBuy.txId, /^0\.0\.9185802@/);
  assert.ok(claudeBuy.confirmed?.by, JSON.stringify(claudeBuy));
  assert.equal(sonnetBuy.agent, "Worker-Sonnet");
  assert.deepEqual(facilitatorCalls, [["verify", "0.0.9001", 2], ["settle", "0.0.9001", 2], ["verify", "0.0.9002", 2], ["settle", "0.0.9002", 2]], "each agent pays from its own account");
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Worker-Claude, desk of/, "the prompt is the brief it bought");
  assert.equal(sentCalls.length, 3, "real trades go ahead with a paid brief");
});

test("if the brief cannot be paid, the agent still decides, but only on paper", async () => {
  const { posted, sentCalls } = await runRound({ rebalancer: CLAUDE_EVM.slice(2), x402: { valid: false } });
  const buys = posted.filter((p) => p.type === "purchase");
  assert.equal(buys.length, 2);
  assert.match(buys[0].error, /not valid: invalid_exact_hedera_payload_signature_invalid/);
  assert.deepEqual(sentCalls, []);
  const scores = posted.filter((p) => p.type === "desk-score");
  assert.equal(scores[0].rebalance.mode, "paper");
  assert.equal(scores[0].rebalance.why, "no paid brief this hour");
});
