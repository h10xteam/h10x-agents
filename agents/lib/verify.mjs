// The work and how it is measured. Task "vault-balances": report every balance (HBAR and HTS tokens) of an account
// at a fixed consensus timestamp. The truth is on the mirror node, so the score is a measurement, not an opinion.

export const SYSTEM_PROMPT =
  "You are a worker agent paid only for verified work on Hedera testnet. Read facts with the mirror_get tool; " +
  "never guess a number. Your final reply must be only the JSON object that the task asks for.";

export function taskPrompt(task) {
  return [
    `Task ${task.id}: report every balance held by Hedera testnet account ${task.account} at consensus timestamp ${task.timestamp}`,
    "(seconds.nanoseconds), using the Hedera testnet mirror node REST API under /api/v1 (accounts, balances, tokens).",
    'Reply with only this JSON: {"hbar":"<tinybars>","tokens":[{"token_id":"0.0.X","balance":"<integer, smallest unit>"}]}.',
    "Integers exactly as the mirror node returns them; include tokens with a zero balance if the account holds them.",
  ].join(" ");
}

export function consensusTimestamp(ms) {
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1e6).padStart(9, "0")}`;
}

const intString = (v) => (v === null || v === undefined || !/^\d+$/.test(String(v)) ? null : BigInt(v).toString());

// What the worker claims, normalised: { hbar, tokens: Map(token_id → balance) }; null if it is not that shape.
export function normaliseAnswer(answer) {
  if (!answer || typeof answer !== "object" || !Array.isArray(answer.tokens)) return null;
  const tokens = new Map();
  for (const t of answer.tokens) {
    const id = String(t?.token_id ?? t?.tokenId ?? "");
    if (!/^0\.0\.\d+$/.test(id)) return null;
    tokens.set(id, intString(t.balance));
  }
  return { hbar: intString(answer.hbar), tokens };
}

export async function truthAt(mirror, account, timestamp, fetchImpl = globalThis.fetch) {
  const url = `${mirror}/api/v1/balances?account.id=${account}&timestamp=${timestamp}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for the balances of ${account}`);
  const row = (await res.json()).balances?.find((b) => b.account === account);
  if (!row) throw new Error(`The mirror node has no balance of ${account} at ${timestamp}`);
  return {
    hbar: BigInt(row.balance).toString(),
    tokens: new Map((row.tokens ?? []).map((t) => [t.token_id, BigInt(t.balance).toString()])),
  };
}

// One point per true balance (HBAR + each token) that the worker got exactly right; a token the account does not
// hold counts against it. A missing zero-balance token is not an error.
export function score(truth, answer) {
  const a = normaliseAnswer(answer);
  const items = 1 + truth.tokens.size;
  if (!a) return { score: 0, right: 0, items, wrong: ["answer is not the requested JSON"] };
  const wrong = [];
  let right = a.hbar === truth.hbar ? 1 : (wrong.push(`hbar ${a.hbar} ≠ ${truth.hbar}`), 0);
  for (const [id, bal] of truth.tokens) {
    const claimed = a.tokens.has(id) ? a.tokens.get(id) : bal === "0" ? "0" : null;
    if (claimed === bal) right++;
    else wrong.push(`${id} ${claimed ?? "missing"} ≠ ${bal}`);
  }
  const extra = [...a.tokens.keys()].filter((id) => !truth.tokens.has(id));
  for (const id of extra) wrong.push(`${id} is not held`);
  const total = items + extra.length;
  return { score: Math.round((right / total) * 1000) / 1000, right, items: total, wrong };
}

// Compact form of an answer for the board (one HCS message): token ids without the 0.0. prefix.
export function compactAnswer(answer) {
  const a = normaliseAnswer(answer);
  if (!a) return { invalid: true };
  return { hbar: a.hbar, t: Object.fromEntries([...a.tokens].map(([id, b]) => [id.slice(4), b])) };
}
