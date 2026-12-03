import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connect, httpTransport, parseSse, resultData, stdioTransport, toolSignature } from "../agents/lib/mcp.mjs";
import { assertTestnet, credentialServer, expand, findPlugin, paymentsServer, signerEnv } from "../agents/lib/plugin.mjs";
import { preview, redact } from "../agents/lib/redact.mjs";
import { contextArgs, probe, publicKeysIn } from "../agents/tools/probe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SIGNER = path.join(here, "fixtures", "fake-signer.mjs");
const HEX64 = "ab".repeat(32);
const PUB = "02" + "cd".repeat(32);

// Fake remote payments server: Streamable HTTP, answers in SSE split across chunks, with a session id.
function fakeRemote() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.method === "DELETE") {
        seen.push({ method: "DELETE", session: req.headers["mcp-session-id"] });
        res.writeHead(200).end();
        return;
      }
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, session: req.headers["mcp-session-id"], protocol: req.headers["mcp-protocol-version"], params: msg.params });
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result;
      if (msg.method === "initialize") {
        result = { protocolVersion: "2025-06-18", serverInfo: { name: "fake-payments", version: "9" }, capabilities: { tools: {} } };
      } else if (msg.method === "tools/list" && !msg.params?.cursor) {
        result = {
          tools: [
            { name: "get_capabilities", inputSchema: { type: "object", properties: {} } },
            { name: "build_intent", inputSchema: { type: "object", properties: { agent_mandate_id: { type: "string" }, value: { type: "string" } }, required: ["agent_mandate_id"] } },
          ],
          nextCursor: "p2",
        };
      } else if (msg.method === "tools/list") {
        result = { tools: [{ name: "resolve_agent_context", inputSchema: { type: "object", properties: { agent_pub_keys: { type: "array", items: { type: "string" } }, state: { type: "boolean" } }, required: ["agent_pub_keys"] } }] };
      } else if (msg.method === "tools/call" && msg.params.name === "get_capabilities") {
        result = { content: [{ type: "text", text: "plain text capabilities" }] };
      } else if (msg.method === "tools/call" && msg.params.name === "resolve_agent_context") {
        result = { structuredContent: { mandates: [{ id: "m-1", nonce: 3, keys: msg.params.arguments.agent_pub_keys }] }, content: [] };
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown" } }));
        return;
      }
      const sse = `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\r\n\r\n`;
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s-1" });
      res.write(": comment\n\n");
      res.write(sse.slice(0, 20));
      setTimeout(() => res.end(sse.slice(20)), 5);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/mcp` })));
}

test("parseSse keeps incomplete events for later and ignores comments", () => {
  const [a, rest] = parseSse(': hi\n\ndata: {"id":1}\n\ndata: {"id"');
  assert.deepEqual(a, [{ id: 1 }]);
  assert.equal(rest, 'data: {"id"');
  const [b] = parseSse(rest + ':2}\r\n\r\n');
  assert.deepEqual(b, [{ id: 2 }]);
});

test("HTTP transport: session id, protocol header, paging and SSE chunks", async () => {
  const { server, seen, url } = await fakeRemote();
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
  assert.equal(keys.keys[0].publicKey, PUB);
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
  const { server, url } = await fakeRemote();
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
    assert.match(text, /"id":"m-1"/);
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
