// Fake local signer for tests: an MCP server over stdio with list-agent-keys.
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const PUB = "02" + "cd".repeat(32);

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
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ keys: [{ did: "did:example:1", publicKey: PUB, privateKey: "ab".repeat(32), label: "burnbytes" }] }) }] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } });
  }
});
