// Worker brains: Claude (Anthropic API) and Gemini (Google AI API), each with one tool, `mirror_get`, that reads
// the Hedera testnet mirror node. Plain HTTPS, no SDKs. The API keys arrive as systemd credentials.

export const MAX_TOOL_CALLS = 8;
const MIRROR_PATH = /^\/api\/v1\/[A-Za-z0-9/._?=&:,-]+$/;
const TOOL = {
  name: "mirror_get",
  description:
    "GET a path of the Hedera TESTNET mirror node REST API and return the JSON response. " +
    "The path must start with /api/v1/ (for example /api/v1/accounts/0.0.2).",
  schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

export function mirrorTool(mirror, fetchImpl = globalThis.fetch) {
  return async ({ path } = {}) => {
    if (typeof path !== "string" || !MIRROR_PATH.test(path)) return JSON.stringify({ error: "path must start with /api/v1/" });
    try {
      const res = await fetchImpl(new URL(path, mirror).href, { signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      return (res.ok ? text : JSON.stringify({ status: res.status, body: text.slice(0, 500) })).slice(0, 8_000);
    } catch (e) {
      return JSON.stringify({ error: String(e?.message ?? e) });
    }
  };
}

// The first JSON object in a model's final text (models sometimes wrap it in prose or a code fence).
// The first JSON object in a reply, also inside prose or a code fence. With `want`, only an object that has one of
// those keys: a reply cut off mid-object must not be read from a complete inner piece of it.
export function extractJson(text, { want } = {}) {
  const s = String(text ?? "");
  const fits = (o) => !want || (o && typeof o === "object" && !Array.isArray(o) && want.some((k) => k in o));
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try {
          const o = JSON.parse(s.slice(start, i + 1));
          if (fits(o)) return o;
        } catch {
          // not JSON: try the next opening brace
        }
        break;
      }
    }
  }
  return null;
}

// Busy or overloaded providers (429, 5xx) get two more tries, as any careful agent would do.
export const RETRY_DELAYS_MS = [5_000, 15_000];
const TRANSIENT = new Set([429, 500, 502, 503, 504, 529]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postJson(fetchImpl, url, headers, body, who, delays = RETRY_DELAYS_MS) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text);
    if (TRANSIENT.has(res.status) && attempt < delays.length) {
      await sleep(delays[attempt]);
      continue;
    }
    const err = new Error(`${who} HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
}

// Replies get room to finish: a reply that hits max_tokens is cut off, and a cut-off decision has no JSON to read.
export const MAX_TOKENS = 4_000;

export async function runClaude({ key, model, system, prompt, tool, fetchImpl = globalThis.fetch, retryDelays = RETRY_DELAYS_MS, maxTokens = MAX_TOKENS }) {
  const messages = [{ role: "user", content: prompt }];
  const usage = { input: 0, output: 0, toolCalls: 0 };
  for (let turn = 0; turn <= MAX_TOOL_CALLS; turn++) {
    const r = await postJson(
      fetchImpl,
      "https://api.anthropic.com/v1/messages",
      { "x-api-key": key, "anthropic-version": "2023-06-01" },
      { model, max_tokens: maxTokens, system, messages, ...(tool ? { tools: [{ name: TOOL.name, description: TOOL.description, input_schema: TOOL.schema }] } : {}) },
      "Anthropic",
      retryDelays,
    );
    usage.input += r.usage?.input_tokens ?? 0;
    usage.output += r.usage?.output_tokens ?? 0;
    messages.push({ role: "assistant", content: r.content });
    const calls = (r.content ?? []).filter((b) => b.type === "tool_use");
    if (!calls.length || !tool) {
      const text = (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      return { text, usage, model: r.model ?? model, stopReason: r.stop_reason ?? null };
    }
    const results = [];
    for (const c of calls) {
      usage.toolCalls++;
      results.push({ type: "tool_result", tool_use_id: c.id, content: await tool(c.input) });
    }
    messages.push({ role: "user", content: results });
  }
  throw new Error(`Claude used more than ${MAX_TOOL_CALLS} tool calls`);
}

const GEMINI = "https://generativelanguage.googleapis.com/v1beta";

// If the configured model is gone, take the newest available "flash" model that can generate content.
export async function pickGeminiModel({ key, wanted, fetchImpl = globalThis.fetch }) {
  const res = await fetchImpl(`${GEMINI}/models?pageSize=200`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Gemini models HTTP ${res.status}`);
  const names = ((await res.json()).models ?? [])
    .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((m) => String(m.name).replace(/^models\//, ""));
  if (names.includes(wanted)) return wanted;
  const flash = names.filter((n) => /^gemini-[\d.]+-flash$/.test(n));
  const pick = flash.sort((a, b) => parseFloat(b.split("-")[1]) - parseFloat(a.split("-")[1]))[0];
  if (!pick) throw new Error(`No Gemini flash model available (wanted ${wanted})`);
  return pick;
}

export async function runGemini({ key, model, system, prompt, tool, fetchImpl = globalThis.fetch, retryDelays = RETRY_DELAYS_MS }) {
  const contents = [{ role: "user", parts: [{ text: prompt }] }];
  const usage = { input: 0, output: 0, toolCalls: 0 };
  const body = () => ({
    systemInstruction: { parts: [{ text: system }] },
    contents,
    tools: [{ functionDeclarations: [{ name: TOOL.name, description: TOOL.description, parameters: TOOL.schema }] }],
  });
  for (let turn = 0; turn <= MAX_TOOL_CALLS; turn++) {
    let r;
    try {
      r = await postJson(fetchImpl, `${GEMINI}/models/${model}:generateContent`, { "x-goog-api-key": key }, body(), "Gemini", retryDelays);
    } catch (e) {
      if (e.status !== 404 || turn > 0) throw e;
      model = await pickGeminiModel({ key, wanted: model, fetchImpl });
      r = await postJson(fetchImpl, `${GEMINI}/models/${model}:generateContent`, { "x-goog-api-key": key }, body(), "Gemini", retryDelays);
    }
    usage.input += r.usageMetadata?.promptTokenCount ?? 0;
    usage.output += r.usageMetadata?.candidatesTokenCount ?? 0;
    const content = r.candidates?.[0]?.content;
    if (!content) throw new Error(`Gemini returned no candidate (${r.promptFeedback?.blockReason ?? "no reason"})`);
    contents.push(content);
    const calls = (content.parts ?? []).filter((p) => p.functionCall);
    if (!calls.length) {
      return { text: (content.parts ?? []).map((p) => p.text ?? "").join("\n"), usage, model };
    }
    const parts = [];
    for (const c of calls) {
      usage.toolCalls++;
      const out = await tool(c.functionCall.args ?? {});
      parts.push({ functionResponse: { name: c.functionCall.name, response: { content: out } } });
    }
    contents.push({ role: "user", parts });
  }
  throw new Error(`Gemini used more than ${MAX_TOOL_CALLS} tool calls`);
}

export function runWorker(provider, args) {
  if (provider === "anthropic") return runClaude(args);
  if (provider === "gemini") return runGemini(args);
  throw new Error(`Unknown provider ${provider}`);
}
