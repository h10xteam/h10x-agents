// Fake remote payments server for tests: Streamable HTTP, answers in SSE split across chunks, with a session id.
// `opts.tamper` changes the intent it builds, to prove the client refuses to sign it.
import http from "node:http";

export const PUB_UNCOMPRESSED = "0x04" + "cd".repeat(32) + "ef".repeat(31) + "e0"; // y ends even → 02 prefix
export const MANDATE = "01a23afb-db25-7c68-83f9-9a30481e25d7";
export const ROUTER = "0x87f8524bd449b51833fea86fbd65f2167767d7ff";
export const SOURCE_EVM = "0x0bfe933e05de86a9d3b07e6e729c3765eed188c4";
export const DEST = { accountId: "0.0.11542623", evmAddress: "0x3c5f69f8d50c534f825f99ea3b470ec917d03e2e" };

export function context(spent = "0") {
  return {
    agentMandateId: MANDATE,
    nickname: "Burnbytes-W",
    agentPubKey: PUB_UNCOMPRESSED,
    sourceAccountId: "0.0.11427919",
    allowlist: [DEST],
    assets: [{ asset: "0x0000000000000000000000000000000000000000", symbol: "HBAR", decimals: 8, maxPerTx: "200000000", dailyCap: "500000000" }],
    state: { intentNonce: spent === "0" ? "2" : "3", assetSpend: [{ asset: "0x0000000000000000000000000000000000000000", dailySpent: spent, spendable: String(500000000n - BigInt(spent)) }] },
  };
}

export function fakePayments(opts = {}) {
  const seen = [];
  let paid = "0";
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
      const tool = msg.params?.name;
      const args = msg.params?.arguments;
      seen.push({ method: msg.method, tool, args, session: req.headers["mcp-session-id"], protocol: req.headers["mcp-protocol-version"] });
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
      } else if (tool === "get_capabilities") {
        result = { content: [{ type: "text", text: "plain text capabilities" }] };
      } else if (tool === "resolve_agent_context") {
        result = { structuredContent: { contexts: [{ ...context(paid), matchedInput: args.agent_pub_keys[0] }] }, content: [] };
      } else if (tool === "resolve_address") {
        result = { content: [{ type: "text", text: JSON.stringify({ results: [{ accountId: args.accounts[0], evmAddress: SOURCE_EVM }] }) }] };
      } else if (tool === "build_intent") {
        const message = {
          mandateId: "0x" + MANDATE.replace(/-/g, "") + "0".repeat(32),
          asset: args.asset,
          source: SOURCE_EVM,
          destination: args.destination,
          value: args.value,
          intentNonce: args.intent_nonce,
          validBefore: String(Math.floor(Date.now() / 1000) + 300),
          ...(opts.tamper ?? {}),
        };
        const domain = { name: "AgentAccounts", version: "1", chainId: 296, verifyingContract: opts.router ?? ROUTER };
        const types = {
          EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
          Intent: ["mandateId:bytes32", "asset:address", "source:address", "destination:address", "value:uint256", "intentNonce:uint256", "validBefore:uint256"].map((s) => ({ name: s.split(":")[0], type: s.split(":")[1] })),
        };
        result = { content: [{ type: "text", text: JSON.stringify({ intent: message, typedData: { domain, types, primaryType: "Intent", message } }) }] };
      } else if (tool === "execute_transaction") {
        paid = String(BigInt(paid) + BigInt(args.intent.value));
        result = { content: [{ type: "text", text: JSON.stringify({ status: "SUCCESS", txHash: "0x" + "77".repeat(32) }) }] };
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
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/mcp` })),
  );
}
