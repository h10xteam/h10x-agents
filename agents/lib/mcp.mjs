// Minimal MCP client (JSON-RPC 2.0) with no dependencies.
// Two transports: Streamable HTTP (remote servers) and stdio (local servers started as a child process).

import { spawn } from "node:child_process";

export const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "h10x-agents", version: "0.1.0" };

export class McpError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "McpError";
    this.detail = detail;
  }
}

function rpcResult(msg) {
  if (msg.error) throw new McpError(msg.error.message || "MCP error", msg.error);
  return msg.result;
}

function rpc(method, params, id) {
  const msg = { jsonrpc: "2.0" };
  if (id !== undefined) msg.id = id;
  msg.method = method;
  if (params !== undefined) msg.params = params;
  return msg;
}

// Parses the complete Server-Sent Events in `buffer`. Returns [messages, unparsedRest].
export function parseSse(buffer) {
  const parts = buffer.replace(/\r\n/g, "\n").split("\n\n");
  const rest = parts.pop();
  const out = [];
  for (const event of parts) {
    const data = event
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // not a JSON-RPC message: ignore
    }
  }
  return [out, rest];
}

// onCall({ label, ms, ok, timedOut, phase, detail }) is told about every request: which tool, how long it took, and
// where it stopped if it failed, so a slow server shows up in the logs by name.
export function httpTransport(url, { fetchImpl = globalThis.fetch, timeoutMs = 30_000, onCall = null } = {}) {
  let sessionId = null;
  let protocol = null;
  let nextId = 1;

  function headers() {
    const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (sessionId) h["mcp-session-id"] = sessionId;
    if (protocol) h["mcp-protocol-version"] = protocol;
    return h;
  }

  async function readSse(res, id) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) buf += decoder.decode(value, { stream: true });
        const [msgs, rest] = parseSse(done ? buf + "\n\n" : buf);
        buf = rest;
        const hit = msgs.find((m) => m && m.id === id && ("result" in m || "error" in m));
        if (hit) return rpcResult(hit);
        if (done) throw new McpError("The server closed the stream without a reply");
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  async function send(msg, opts = {}) {
    const limit = opts.timeoutMs ?? timeoutMs;
    const label = msg.method === "tools/call" ? (msg.params?.name ?? msg.method) : msg.method;
    const started = Date.now();
    const at = { phase: "waiting for the reply" };
    try {
      const out = await sendOnce(msg, limit, at);
      onCall?.({ label, ms: Date.now() - started, ok: true, detail: opts.detail ?? null });
      return out;
    } catch (e) {
      const ms = Date.now() - started;
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      onCall?.({ label, ms, ok: false, timedOut, phase: at.phase, detail: opts.detail ?? null });
      if (timedOut) throw new McpError(`Timeout on ${label} after ${(ms / 1000).toFixed(1)} s, ${at.phase}`);
      throw e;
    }
  }

  async function sendOnce(msg, limit, at) {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(limit),
    });
    at.phase = "reading the reply";
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    if (!("id" in msg)) {
      await res.body?.cancel?.().catch(() => {});
      if (!res.ok) throw new McpError(`HTTP ${res.status} on ${msg.method}`);
      return null;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new McpError(`HTTP ${res.status} on ${msg.method}: ${text.slice(0, 300)}`);
    }
    const type = res.headers.get("content-type") || "";
    if (type.includes("text/event-stream")) return readSse(res, msg.id);
    return rpcResult(await res.json());
  }

  return {
    request: (method, params, opts) => send(rpc(method, params, nextId++), opts),
    notify: (method, params) => send(rpc(method, params)),
    setProtocol(v) {
      protocol = v;
    },
    async close() {
      if (!sessionId) return;
      try {
        const res = await fetchImpl(url, { method: "DELETE", headers: headers(), signal: AbortSignal.timeout(5_000) });
        await res.body?.cancel?.().catch(() => {});
      } catch {
        // the session expires on its own
      }
    },
  };
}

export function stdioTransport({ command, args = [], env, cwd, timeoutMs = 30_000 }) {
  const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  let buf = "";
  let errTail = "";
  let ended = null;

  const failAll = (err) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  };
  const write = (msg) => {
    if (!ended) child.stdin.write(JSON.stringify(msg) + "\n");
  };

  child.on("error", (e) => {
    ended = ended || new McpError(`Cannot start ${command}: ${e.message}`);
    failAll(ended);
  });
  child.on("exit", (code, signal) => {
    const tail = errTail.trim().slice(-300);
    ended = ended || new McpError(`Local server exited (${code ?? signal})${tail ? `: ${tail}` : ""}`);
    failAll(ended);
  });
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    errTail = (errTail + d).slice(-2000);
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.method && "id" in msg) {
        // a request from the server: answer ping, refuse the rest
        write(
          msg.method === "ping"
            ? { jsonrpc: "2.0", id: msg.id, result: {} }
            : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } },
        );
        continue;
      }
      if ("id" in msg && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        try {
          p.resolve(rpcResult(msg));
        } catch (e) {
          p.reject(e);
        }
      }
    }
  });

  return {
    request(method, params, opts = {}) {
      if (ended) return Promise.reject(ended);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new McpError(`Timeout on ${method === "tools/call" ? params?.name : method}`));
        }, opts.timeoutMs ?? timeoutMs);
        pending.set(id, { resolve, reject, timer });
        write(rpc(method, params, id));
      });
    },
    async notify(method, params) {
      write(rpc(method, params));
      return null;
    },
    setProtocol() {},
    async close() {
      if (ended) return;
      child.stdin.end();
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGTERM");
          resolve();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

export function resultText(result) {
  return (result?.content ?? [])
    .filter((c) => c && c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

// What a tool returned: structuredContent if present, else its text parsed as JSON, else the text.
export function resultData(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = resultText(result);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function connect(transport) {
  let init;
  try {
    init = await transport.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    transport.setProtocol(init?.protocolVersion || PROTOCOL_VERSION);
    await transport.notify("notifications/initialized");
  } catch (e) {
    await transport.close().catch(() => {});
    throw e;
  }
  return {
    serverInfo: init?.serverInfo ?? null,
    protocolVersion: init?.protocolVersion ?? null,
    async listTools() {
      const tools = [];
      let cursor;
      do {
        const r = await transport.request("tools/list", cursor ? { cursor } : {});
        tools.push(...(r?.tools ?? []));
        cursor = r?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name, args = {}, opts) {
      const r = await transport.request("tools/call", { name, arguments: args }, opts);
      if (r?.isError) throw new McpError(`${name} failed: ${resultText(r).slice(0, 500)}`, r);
      return r;
    },
    close: () => transport.close(),
  };
}

// One line per tool: name(arg*: type, ...) — * marks required arguments.
export function toolSignature(tool) {
  const schema = tool?.inputSchema ?? {};
  const required = new Set(schema.required ?? []);
  const args = Object.entries(schema.properties ?? {}).map(
    ([k, v]) => `${k}${required.has(k) ? "*" : ""}: ${schemaType(v)}`,
  );
  return `${tool.name}(${args.join(", ")})`;
}

function schemaType(v) {
  if (!v || typeof v !== "object") return "any";
  if (v.enum) return v.enum.map((e) => JSON.stringify(e)).join("|");
  if (v.anyOf || v.oneOf) return (v.anyOf || v.oneOf).map(schemaType).join("|");
  if (v.type === "array") return `${schemaType(v.items)}[]`;
  if (v.type === "object" && v.properties) {
    const req = new Set(v.required ?? []);
    return `{${Object.keys(v.properties)
      .map((k) => k + (req.has(k) ? "*" : ""))
      .join(", ")}}`;
  }
  return Array.isArray(v.type) ? v.type.join("|") : (v.type ?? "any");
}
