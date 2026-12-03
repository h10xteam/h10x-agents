// Fake local signer for tests: an MCP server over stdio with list-agent-keys and sign-eip712-payload.
// FAKE_SIGN_LOG: file where every signing request is appended (to prove when nothing was signed).
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const PUB = "0x02" + "cd".repeat(32);
const ok = (id, payload) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });

process.stdout.write("not json, a log line\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined || msg.method === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, serverInfo: { name: "fake-signer", version: "1" }, capabilities: { tools: {} } } });
    send({ jsonrpc: "2.0", id: 999, method: "ping" });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "list-agent-keys", inputSchema: { type: "object", properties: {} } }, { name: "sign-eip712-payload", inputSchema: { type: "object", properties: { domain: { type: "object" }, types: { type: "object" }, message: { type: "object" }, did: { type: "string" } }, required: ["domain", "types", "message"] } }] } });
  } else if (msg.method === "tools/call" && msg.params.name === "list-agent-keys") {
    ok(msg.id, [{ did: PUB, label: "burnbytes", privateKey: "ab".repeat(32), keyManager: "local_encrypted" }]);
  } else if (msg.method === "tools/call" && msg.params.name === "sign-eip712-payload") {
    const a = msg.params.arguments;
    if (process.env.FAKE_SIGN_LOG) fs.appendFileSync(process.env.FAKE_SIGN_LOG, JSON.stringify(a) + "\n");
    if (a.types.EIP712Domain) send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "ambiguous primary types" }] } });
    else ok(msg.id, { did: a.did, signature: "0x" + "11".repeat(65) });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } });
  }
});
