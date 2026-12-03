import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { consensusDate, decodeMessage, encodeMessage, readBoard } from "../agents/lib/board.mjs";
import { loadConfig } from "../agents/lib/config.mjs";
import { ECDSA_DER_PREFIX, parseOperatorKey } from "../agents/lib/hedera.mjs";
import { needSecret, readSecret } from "../agents/lib/secrets.mjs";
import { init, read } from "../agents/tools/board.mjs";

const HEXKEY = "1f".repeat(32);
const PUB = "02" + "aa".repeat(32);

// Minimal stand-in for the Hedera SDK: records what would be sent.
function fakeSdk() {
  const sent = [];
  const key = { publicKey: { toStringRaw: () => PUB } };
  class Tx {
    constructor(kind) {
      this.kind = kind;
      this.fields = {};
    }
    execute() {
      sent.push({ kind: this.kind, ...this.fields });
      const n = sent.length;
      return {
        transactionId: { toString: () => `0.0.11696126@170000000${n}.0` },
        getReceipt: async () => ({ topicId: { toString: () => "0.0.777" }, topicSequenceNumber: n - 1 }),
      };
    }
  }
  class TopicCreateTransaction extends Tx {
    constructor() {
      super("create");
    }
    setTopicMemo(v) {
      this.fields.memo = v;
      return this;
    }
    setAdminKey(v) {
      this.fields.admin = v.toStringRaw();
      return this;
    }
    setSubmitKey(v) {
      this.fields.submit = v.toStringRaw();
      return this;
    }
  }
  class TopicMessageSubmitTransaction extends Tx {
    constructor() {
      super("submit");
    }
    setTopicId(v) {
      this.fields.topic = v;
      return this;
    }
    setMessage(v) {
      this.fields.message = v;
      return this;
    }
  }
  return {
    sent,
    PrivateKey: { fromStringECDSA: (t) => (t === HEXKEY ? key : null), fromStringDer: () => key },
    AccountId: { fromString: (s) => s },
    TopicId: { fromString: (s) => s },
    Client: { forTestnet: () => ({ setOperator() { return this; }, close() {} }) },
    TopicCreateTransaction,
    TopicMessageSubmitTransaction,
  };
}

function mirrorFetch(pages, account = { key: { _type: "ECDSA_SECP256K1", key: PUB }, balance: { balance: 100000000000 } }) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname.startsWith("/api/v1/accounts/")) return new Response(JSON.stringify(account));
    const page = pages.shift();
    return page ? new Response(JSON.stringify(page)) : new Response("{}", { status: 404 });
  };
  f.calls = calls;
  return f;
}

const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64");
const config = { network: "testnet", mirror: "https://mirror.test", operator: "0.0.11696126", board: null };

test("board messages: v1, known types, one HCS message at most", () => {
  const text = encodeMessage({ type: "task", v: 7, id: "t1" });
  assert.deepEqual(JSON.parse(text), { v: 1, type: "task", id: "t1" });
  assert.throws(() => encodeMessage({ type: "spam" }), /Unknown/);
  assert.throws(() => encodeMessage({ type: "hello", note: "x".repeat(1100) }), /too long/);
  assert.deepEqual(decodeMessage(b64({ v: 1, type: "hello" })), { v: 1, type: "hello" });
  assert.equal(decodeMessage(b64("not json")), null);
  assert.equal(decodeMessage(b64({ v: 2, type: "hello" })), null);
  assert.equal(consensusDate("1796319446.797439564").toISOString(), "2026-12-03T17:37:26.797Z");
});

test("readBoard follows the mirror node pages", async () => {
  const f = mirrorFetch([
    { messages: [{ sequence_number: 1, consensus_timestamp: "1.0", payer_account_id: "0.0.1", message: b64({ v: 1, type: "hello" }) }], links: { next: "/api/v1/topics/0.0.777/messages?order=asc&limit=1&sequencenumber=gt:1" } },
    { messages: [{ sequence_number: 2, consensus_timestamp: "2.0", payer_account_id: "0.0.1", message: b64("junk") }], links: { next: null } },
  ]);
  const msgs = await readBoard("https://mirror.test", "0.0.777", { fetchImpl: f, limit: 1 });
  assert.deepEqual(msgs.map((m) => [m.sequence, m.msg?.type ?? null]), [[1, "hello"], [2, null]]);
  assert.equal(f.calls[1], "https://mirror.test/api/v1/topics/0.0.777/messages?order=asc&limit=1&sequencenumber=gt:1");
  await assert.rejects(readBoard("https://mirror.test", "0.0.777", { fetchImpl: mirrorFetch([]) }), /not found/);
  await assert.rejects(readBoard("https://mirror.test", "x"), /Not a topic id/);
});

test("secrets come only from the credentials directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}\n`);
  assert.equal(readSecret("hedera-key", { CREDENTIALS_DIRECTORY: dir }), `0x${HEXKEY}`);
  assert.equal(readSecret("hedera-key", {}), null);
  assert.equal(readSecret("../x", { CREDENTIALS_DIRECTORY: dir }), null);
  assert.throws(() => needSecret("gemini-key", { CREDENTIALS_DIRECTORY: dir }), /hagente correr/);
});

test("operator key: ECDSA only", () => {
  const sdk = fakeSdk();
  assert.ok(parseOperatorKey(sdk, `0x${HEXKEY}`));
  assert.ok(parseOperatorKey(sdk, ECDSA_DER_PREFIX + HEXKEY));
  assert.throws(() => parseOperatorKey(sdk, "302e0201003005" + "06032b657004220420" + HEXKEY), /ED25519 is refused|ECDSA/);
  assert.throws(() => parseOperatorKey(sdk, "nope"), /ECDSA/);
});

test("init creates the topic with the board key as submit key, says hello, and refuses a second time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-creds-"));
  fs.writeFileSync(path.join(dir, "hedera-key"), `0x${HEXKEY}`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const sdk = fakeSdk();
  const lines = [];
  const r = await init({ config, env: { CREDENTIALS_DIRECTORY: dir }, fetchImpl: mirrorFetch([]), sdk, home, out: (l) => lines.push(l) });
  assert.equal(r.topicId, "0.0.777");
  assert.deepEqual(sdk.sent[0], { kind: "create", memo: "H10X Agents board v1", admin: PUB, submit: PUB });
  assert.equal(sdk.sent[1].kind, "submit");
  assert.equal(JSON.parse(sdk.sent[1].message).type, "hello");
  const text = lines.join("\n");
  assert.match(text, /key matches · balance 1000\.0000 HBAR/);
  assert.match(text, /hashscan\.io\/testnet\/topic\/0\.0\.777/);
  assert.ok(!text.includes(HEXKEY));
  await assert.rejects(init({ config, env: { CREDENTIALS_DIRECTORY: dir }, fetchImpl: mirrorFetch([]), sdk, home }), /already created/);
  await assert.rejects(init({ config: { ...config, board: "0.0.5" }, sdk, home }), /already exists/);

  const other = fakeSdk();
  const wrongKey = mirrorFetch([], { key: { key: "03" + "bb".repeat(32) }, balance: { balance: 1 } });
  await assert.rejects(
    init({ config, env: { CREDENTIALS_DIRECTORY: dir }, fetchImpl: wrongKey, sdk: other, home: fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-")) }),
    /not the key of 0\.0\.11696126/,
  );
  assert.equal(other.sent.length, 0, "nothing may be sent with a key that is not the account's");
});

test("read prints every message", async () => {
  const lines = [];
  const f = mirrorFetch([{ messages: [{ sequence_number: 1, consensus_timestamp: "1796319446.0", payer_account_id: "0.0.11696126", message: b64({ v: 1, type: "hello", board: "H10X Agents" }) }], links: {} }]);
  await read({ config: { ...config, board: "0.0.777" }, fetchImpl: f, out: (l) => lines.push(l) });
  assert.match(lines.join("\n"), /#1 2026-12-03T17:37:26.000Z hello/);
  assert.equal(loadConfig().operator, "0.0.11696126");
});
