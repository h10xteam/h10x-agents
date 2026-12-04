// The H10X Agents board: one HCS topic where tasks, results, scores and payments are published as JSON (v1).
// Only the board account can write (submit key); anyone can read it from the mirror node.

export const BOARD_MEMO = "H10X Agents board v1";
export const MAX_BYTES = 1024; // one HCS message, no chunking
export const TYPES = ["hello", "agent", "task", "result", "score", "payment", "feedback", "validation", "company", "desk", "decision", "desk-score", "trade", "purchase"];

export function encodeMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw new Error("A board message is a JSON object");
  if (!TYPES.includes(msg.type)) throw new Error(`Unknown board message type: ${msg.type}`);
  const text = JSON.stringify({ v: 1, ...msg, v: 1 });
  const size = Buffer.byteLength(text, "utf8");
  if (size > MAX_BYTES) throw new Error(`Board message too long: ${size} bytes (max ${MAX_BYTES})`);
  return text;
}

export function decodeMessage(base64) {
  try {
    const msg = JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
    return msg && msg.v === 1 && TYPES.includes(msg.type) ? msg : null;
  } catch {
    return null;
  }
}

// Every message of a topic, oldest first, following the mirror node's pages.
export async function readBoard(mirror, topicId, { fetchImpl = globalThis.fetch, limit = 100, after } = {}) {
  if (!/^0\.0\.\d+$/.test(topicId)) throw new Error(`Not a topic id: ${topicId}`);
  const out = [];
  let next = `/api/v1/topics/${topicId}/messages?order=asc&limit=${limit}${after ? `&sequencenumber=gt:${after}` : ""}`;
  while (next) {
    const res = await fetchImpl(new URL(next, mirror).href, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) throw new Error(`Topic ${topicId} not found on the mirror node`);
    if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status}`);
    const page = await res.json();
    for (const m of page.messages ?? []) {
      out.push({
        sequence: m.sequence_number,
        at: m.consensus_timestamp,
        payer: m.payer_account_id,
        msg: decodeMessage(m.message),
      });
    }
    next = page.links?.next ?? null;
  }
  return out;
}

export function consensusDate(ts) {
  const [s, ns = "0"] = String(ts).split(".");
  return new Date(Number(s) * 1000 + Math.floor(Number(ns.padEnd(9, "0")) / 1e6));
}
