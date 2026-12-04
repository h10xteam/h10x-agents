import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AGENT_REGISTRY, agentIdFromLogs, agentSlug, agentURI, feedbackValue, registrationFile, sha256Bytes, toHex } from "../agents/lib/erc8004.mjs";
import { decodeValidationSummary, encodeValidationSummary } from "../docs/lib/erc8004.js";
import { saveWorkerAccount, loadTeam } from "../agents/lib/team.mjs";
import { register } from "../agents/tools/identity.mjs";
import { round } from "../agents/tools/round.mjs";
import { HEXKEY, fakeSdk } from "./fixtures/fake-sdk.mjs";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
const mirror = async (u) => {
  if (u.includes("/api/v1/contracts/0x8004A818")) return json({ contract_id: "0.0.5001" });
  if (u.includes("/api/v1/contracts/0x8004B663")) return json({ contract_id: "0.0.5002" });
  if (u.includes("/api/v1/balances")) return json({ balances: [{ account: "0.0.10872949", balance: 1, tokens: [] }] });
  return json({}, 404);
};
const creds = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}`);
  fs.writeFileSync(path.join(dir, "anthropic-key"), "anthropic-test-key");
  return { CREDENTIALS_DIRECTORY: dir };
};
const config = {
  network: "testnet",
  mirror: "https://mirror.test",
  operator: "0.0.11696126",
  board: "0.0.777",
  verifier: { mandate: "Verifier-A" },
  task: { kind: "vault-balances", account: "0.0.10872949", rewardHbar: "0.1", passScore: 0.9 },
  workers: [{ name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: null }],
};

test("ERC-8004 helpers: agentId from the Registered log, value with 2 decimals, registration file", () => {
  const logs = [
    { topics: ["0xddf252ad1be2c89b69c2b068fc378daa" + "952ba7f163c4a11628f55a4df523b3ef"] },
    { topics: ["0xCA52E62C367D81BB2E328EB795F7C7BA" + "24AFB478408A26C0E201D155C449BC4A", "0x" + "7".padStart(64, "0")] },
  ];
  assert.equal(agentIdFromLogs(logs), "7");
  assert.equal(agentIdFromLogs([]), null);
  assert.deepEqual([feedbackValue(1), feedbackValue(0.667), feedbackValue(0), feedbackValue(2)], [100, 67, 0, 100]);
  assert.equal(agentSlug("Worker-Claude"), "worker-claude");
  assert.equal(agentURI("Worker-Claude"), "https://agents.h10xindex.xyz/agents/worker-claude.json");
  const f = registrationFile({ name: "Worker-Claude", provider: "anthropic", model: "claude-haiku-5-5", payout: "0.0.1" }, { board: "0.0.777", agentId: "7" });
  assert.equal(f.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.deepEqual(f.registrations, [{ agentId: 7, agentRegistry: AGENT_REGISTRY }]);
  assert.deepEqual(f.supportedTrust, ["reputation"]);
  assert.equal(registrationFile({ name: "x" }, { board: "0.0.1" }).registrations.length, 0);
});

test("identity register: each worker signs its own registration; agentId saved and announced", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  saveWorkerAccount(home, "Worker-Claude", { accountId: "0.0.9001", evmAddress: "0x" + "e".repeat(40), keyDer: "der-secret-1", txId: "x" });
  const sdk = fakeSdk();
  const lines = [];
  const done = await register({ config, env: creds(), sdk, home, fetchImpl: mirror, out: (l) => lines.push(l) });
  assert.deepEqual(done.map((d) => [d.name, d.agentId]), [["Worker-Claude", "42"]]);
  const call = sdk.sent.find((s) => s.kind === "contract");
  assert.deepEqual([call.contractId, call.fn, call.params], ["0.0.5001", "register", [["addString", "https://agents.h10xindex.xyz/agents/worker-claude.json"]]]);
  assert.equal(loadTeam(config, home)[0].agentId, "42");
  const announced = JSON.parse(sdk.sent.find((s) => s.kind === "submit").message);
  assert.deepEqual([announced.type, announced.erc8004.agentId, announced.erc8004.registry], ["agent", "42", AGENT_REGISTRY]);
  assert.ok(!lines.join("\n").includes("der-secret"));
  assert.deepEqual(await register({ config, env: creds(), sdk, home, fetchImpl: mirror, out: () => {} }), []);
});

test("round: measured score goes on-chain as ERC-8004 feedback pointing to the board; a failure does not stop the round", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const cfg = { ...config, workers: [{ ...config.workers[0], payout: "0.0.9001", agentId: "42" }] };
  const sdk = fakeSdk();
  const lines = [];
  await round({
    config: cfg, env: creds(), home, sdk, fetchImpl: mirror, noPay: true, out: (l) => lines.push(l),
    runWorkerImpl: async () => ({ text: '{"hbar":"1","tokens":[]}', usage: null }),
  });
  const call = sdk.sent.find((s) => s.kind === "contract");
  assert.equal(call.contractId, "0.0.5002");
  assert.equal(call.fn, "giveFeedback");
  assert.deepEqual(call.params, [
    ["addUint256", 42], ["addInt128", 100], ["addUint8", 2], ["addString", "accuracy"], ["addString", "h10x-vault-balances"],
    ["addString", ""], ["addString", "https://mirror.test/api/v1/topics/0.0.777/messages/3"], ["addBytes32", "bytes32"],
  ]);
  const board = sdk.sent.filter((s) => s.kind === "submit").map((s) => JSON.parse(s.message));
  assert.deepEqual(board.map((m) => m.type), ["task", "result", "score", "feedback"]);
  assert.deepEqual([board[3].agentId, board[3].value, board[3].decimals], ["42", 100, 2]);
  assert.match(lines.join("\n"), /ERC-8004 feedback for Worker-Claude \(agent 42\): 1\.00/);

  const failing = fakeSdk();
  failing.failContracts();
  const lines2 = [];
  await round({ config: cfg, env: creds(), home, sdk: failing, fetchImpl: mirror, noPay: true, out: (l) => lines2.push(l), runWorkerImpl: async () => ({ text: '{"hbar":"1","tokens":[]}', usage: null }) });
  assert.match(lines2.join("\n"), /✗ ERC-8004 feedback for Worker-Claude: CONTRACT_REVERT_EXECUTED/);
  assert.match(lines2.join("\n"), /Round t\d+ done/);
});

test("round: each worker asks for ERC-8004 validation from its own account and the verifier answers with the score", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  saveWorkerAccount(home, "Worker-Claude", { accountId: "0.0.9001", evmAddress: "0x" + "ab".repeat(20), keyDer: "der-secret-worker", txId: "0.0.1@1.1" });
  const cfg = { ...config, workers: [{ ...config.workers[0], payout: "0.0.9001", agentId: "42" }] };
  const VERIFIER = "0xb1d2f296f13e8d5ba0d4324b756fb0000f893241";
  const fetchImpl = async (u) => {
    if (u.includes("/api/v1/contracts/0x8004Cb1B")) return json({ contract_id: "0.0.5003" });
    if (u.includes("/api/v1/accounts/0.0.11696126")) return json({ evm_address: VERIFIER });
    return mirror(u);
  };
  const sdk = fakeSdk();
  const asked = [];
  const lines = [];
  await round({
    config: cfg, env: creds(), home, sdk, fetchImpl, noPay: true, out: (l) => lines.push(l),
    runWorkerImpl: async () => ({ text: '{"hbar":"1","tokens":[]}', usage: null }),
    requestValidationImpl: async (a) => (asked.push(a), { txId: "0.0.9001@7.7" }),
  });
  assert.equal(asked.length, 1);
  const a = asked[0];
  assert.deepEqual([a.contractId, a.accountId, a.keyDer, a.validator, a.agentId], ["0.0.5003", "0.0.9001", "der-secret-worker", VERIFIER, "42"]);
  const board = sdk.sent.filter((s) => s.kind === "submit");
  const result = board.find((s) => JSON.parse(s.message).type === "result");
  assert.equal(a.requestURI, "https://mirror.test/api/v1/topics/0.0.777/messages/2", "the request points to the worker's result message");
  assert.equal(toHex(a.requestHash), toHex(sha256Bytes(result.message)), "and commits to it exactly as published");
  const resp = sdk.sent.find((s) => s.kind === "contract" && s.fn === "validationResponse");
  assert.equal(resp.contractId, "0.0.5003");
  assert.deepEqual(resp.params.map(([m]) => m), ["addBytes32", "addUint8", "addString", "addBytes32", "addString"]);
  assert.deepEqual([resp.params[1][1], resp.params[2][1], resp.params[4][1]], [100, "https://mirror.test/api/v1/topics/0.0.777/messages/3", "h10x-vault-balances"]);
  const v = board.map((s) => JSON.parse(s.message)).find((m) => m.type === "validation");
  assert.deepEqual([v.agent, v.agentId, v.response, v.requestTx], ["Worker-Claude", "42", 100, "0.0.9001@7.7"]);
  assert.match(lines.join("\n"), /validation for Worker-Claude: requested by its own account, answered 100\/100/);

  const broke = await round({
    config: cfg, env: creds(), home, sdk: fakeSdk(), fetchImpl, noPay: true, out: () => {},
    runWorkerImpl: async () => ({ text: '{"hbar":"1","tokens":[]}', usage: null }),
    requestValidationImpl: async () => { throw new Error("INSUFFICIENT_PAYER_BALANCE"); },
  });
  assert.ok(broke.task.id, "a worker without gas does not stop the round");
});

test("panel: Validation Registry summary call, as checked against the live registry on Hedera testnet", () => {
  assert.equal(
    encodeValidationSummary(214, ["0xb1d2f296f13e8d5ba0d4324b756fb0000f893241"], "h10x-vault-balances"),
    "0x1b7cabd6" + "d6".padStart(64, "0") + "60".padStart(64, "0") + "a0".padStart(64, "0") + "1".padStart(64, "0") +
      "b1d2f296f13e8d5ba0d4324b756fb0000f893241".padStart(64, "0") + "13".padStart(64, "0") + "683130782d7661756c742d62616c616e636573".padEnd(64, "0"),
  );
  assert.deepEqual(decodeValidationSummary("0x" + "3".padStart(64, "0") + "64".padStart(64, "0")), { count: 3, average: 100 });
  assert.equal(decodeValidationSummary("0x"), null);
});

