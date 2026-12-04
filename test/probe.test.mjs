import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connect, httpTransport, parseSse, resultData, stdioTransport, toolSignature } from "../agents/lib/mcp.mjs";
import { assertTestnet, credentialServer, expand, findPlugin, paymentsServer, signerEnv } from "../agents/lib/plugin.mjs";
import { preview, redact } from "../agents/lib/redact.mjs";
import { contextArgs, probe, publicKeysIn } from "../agents/tools/probe.mjs";
import { MANDATE, fakePayments } from "./fixtures/fake-payments.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SIGNER = path.join(here, "fixtures", "fake-signer.mjs");
const HEX64 = "ab".repeat(32);
const PUB = "0x02" + "cd".repeat(32);

test("parseSse keeps incomplete events for later and ignores comments", () => {
  const [a, rest] = parseSse(': hi\n\ndata: {"id":1}\n\ndata: {"id"');
  assert.deepEqual(a, [{ id: 1 }]);
  assert.equal(rest, 'data: {"id"');
  const [b] = parseSse(rest + ':2}\r\n\r\n');
  assert.deepEqual(b, [{ id: 2 }]);
});

test("HTTP transport: session id, protocol header, paging and SSE chunks", async () => {
  const { server, seen, url } = await fakePayments();
  try {
    const c = await connect(httpTransport(url));
    assert.equal(c.serverInfo.name, "fake-payments");
    const tools = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["get_capabilities", "build_intent", "resolve_agent_context"]);
    assert.equal(resultData(await c.callTool("get_capabilities")), "plain text capabilities");
    await assert.rejects(c.callTool("nope"), /unknown/);
    await c.close();
    assert.equal(seen[0].session, undefined);
    assert.equal(seen[1].method, "notifications/initialized");
    assert.equal(seen[1].session, "s-1");
    assert.equal(seen[1].protocol, "2025-06-18");
    assert.equal(seen.at(-1).method, "DELETE");
  } finally {
    server.close();
  }
});

test("stdio transport: answers server pings, skips log lines, reports exit", async () => {
  const c = await connect(stdioTransport({ command: process.execPath, args: [FAKE_SIGNER], env: { PATH: process.env.PATH } }));
  assert.equal(c.serverInfo.name, "fake-signer");
  const tools = await c.listTools();
  assert.equal(toolSignature(tools[1]), "sign-eip712-payload(domain*: object, types*: object, message*: object, did: string)");
  const keys = resultData(await c.callTool("list-agent-keys"));
  assert.equal(keys[0].did, PUB);
  await c.close();

  const dead = stdioTransport({ command: process.execPath, args: ["-e", "process.stderr.write('boom'); process.exit(3)"] });
  await assert.rejects(dead.request("initialize", {}), /exited \(3\): boom/);
});

test("redact hides secret fields and 64-hex values, keeps public keys", () => {
  const r = redact({ privateKey: "x", nested: [{ seedPhrase: "a b c" }], note: `k=0x${HEX64}.`, pub: PUB, addr: "0x" + "1".repeat(40) });
  assert.equal(r.privateKey, "[hidden]");
  assert.equal(r.nested[0].seedPhrase, "[hidden]");
  assert.equal(r.note, "k=[hidden].");
  assert.equal(r.pub, PUB);
  assert.equal(r.addr, "0x" + "1".repeat(40));
  assert.match(preview("x".repeat(50), 10), /^x{10}… \(40 more/);
});

test("publicKeysIn finds compressed and uncompressed keys, not signatures", () => {
  const unc = "04" + "ef".repeat(64);
  const sig = "02" + "9".repeat(128);
  assert.deepEqual(publicKeysIn({ a: [PUB, `0x${unc}`], b: `sig ${sig}` }), [PUB, `0x${unc}`]);
  assert.deepEqual(publicKeysIn(`keys: ${PUB}, ${PUB}`), [PUB]);
});

test("contextArgs fills the array argument and state", () => {
  const tool = { inputSchema: { properties: { agent_pub_keys: { type: "array" }, state: { type: "boolean" }, other: { type: "string" } } } };
  assert.deepEqual(contextArgs(tool, [PUB]), { agent_pub_keys: [PUB], state: true });
});

test("findPlugin reads .mcp.json like Claude Code and keeps testnet only", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-home-"));
  const root = path.join(home, ".claude/plugins/cache/haa/hedera-agent-accounts/0.1.0-1");
  fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude-plugin/plugin.json"), JSON.stringify({ name: "hedera-agent-accounts", version: "0.1.0-1" }));
  fs.writeFileSync(
    path.join(root, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "hedera-payments": { type: "http", url: "https://testnet.agent-accounts.hedera.com/mcp" },
        "agent-credential": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/servers/agent-credential-mcp.mjs"], env: { AGENT_CREDENTIAL_HOME: "~/.hedera-agent-accounts/claude", X: "${NOPE:-dflt}" } },
      },
    }),
  );
  const p = findPlugin({ home, env: {} });
  assert.equal(p.version, "0.1.0-1");
  assert.equal(paymentsServer(p).url, "https://testnet.agent-accounts.hedera.com/mcp");
  const cred = credentialServer(p);
  assert.equal(cred.args[0], path.join(root, "servers/agent-credential-mcp.mjs"));
  assert.equal(cred.env.AGENT_CREDENTIAL_HOME, path.join(home, ".hedera-agent-accounts/claude"));
  assert.equal(cred.env.X, "dflt");
  assert.deepEqual(Object.keys(signerEnv(cred, { PATH: "/bin", SECRET: "x" })).sort(), ["AGENT_CREDENTIAL_HOME", "PATH", "X"]);
  assert.equal(expand("~/a", { HOME: "/h" }), "/h/a");
  assert.throws(() => assertTestnet("https://mainnet.agent-accounts.hedera.com/mcp"), /Refusing/);
  assert.throws(() => assertTestnet("http://testnet.agent-accounts.hedera.com/mcp"), /Refusing/);
  assert.throws(() => findPlugin({ home: fs.mkdtempSync(path.join(os.tmpdir(), "h10x-empty-")) }), /not found/);
});

test("probe end to end against fakes: lists tools, finds keys, asks for mandates, saves a redacted copy", async () => {
  const { server, url } = await fakePayments();
  const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), "h10x-save-"));
  const lines = [];
  try {
    const plugin = {
      name: "hedera-agent-accounts",
      version: "test",
      root: "/x",
      servers: {
        "hedera-payments": { type: "http", url },
        "agent-credential": { type: "stdio", command: process.execPath, args: [FAKE_SIGNER], env: {} },
      },
    };
    const r = await probe({ plugin, out: (l) => lines.push(l), allowAnyHost: true, saveDir });
    const text = lines.join("\n");
    assert.equal(r.ok, true, text);
    assert.match(text, /build_intent\(agent_mandate_id\*: string, value: string\)/);
    assert.match(text, /public keys found: 1/);
    assert.ok(text.includes(MANDATE));
    assert.ok(!text.includes(HEX64), "a 64-hex value reached the output");
    assert.match(text, /Nothing was signed or paid/);
    const saved = fs.readdirSync(saveDir);
    assert.equal(saved.length, 1);
    const file = path.join(saveDir, saved[0]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, "utf8").includes(HEX64));

    const refused = await probe({ plugin, out: () => {}, saveDir });
    assert.equal(refused.ok, false);
  } finally {
    server.close();
  }
});

test("http transport: per-call time limits, and every call named and timed, with where a timeout stopped", async () => {
  const { httpTransport } = await import("../agents/lib/mcp.mjs");
  const calls = [];
  const hang = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
  const tr = httpTransport("https://payments.test/mcp", { fetchImpl: hang, timeoutMs: 5_000, onCall: (c) => calls.push(c) });
  const started = Date.now();
  const keepAlive = setInterval(() => {}, 1_000); // AbortSignal.timeout's timer does not hold the event loop open
  const err = await tr.request("tools/call", { name: "resolve_agent_context", arguments: {} }, { timeoutMs: 40, detail: "1 key" }).catch((e) => e);
  clearInterval(keepAlive);
  assert.ok(Date.now() - started < 2_000, "the per-call limit wins over the transport's");
  assert.match(err.message, /^Timeout on resolve_agent_context after 0\.\d s, waiting for the reply$/);
  assert.deepEqual([calls[0].label, calls[0].ok, calls[0].timedOut, calls[0].detail], ["resolve_agent_context", false, true, "1 key"]);
  const quick = httpTransport("https://payments.test/mcp", {
    fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: 1 } }), { headers: { "content-type": "application/json" } }),
    onCall: (c) => calls.push(c),
  });
  assert.deepEqual(await quick.request("tools/call", { name: "build_intent", arguments: {} }), { ok: 1 });
  assert.deepEqual([calls[1].label, calls[1].ok], ["build_intent", true]);
});

