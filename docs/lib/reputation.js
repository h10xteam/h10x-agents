// Reputation and earned autonomy, computed only from what is on the board (HCS). Shared by the web panel and the
// agents. No dependencies: it runs in the browser and in Node.
//
// The leash: how much an agent may spend grows with its measured results and a failure cuts it back.
//   Probation  new, recently failed, or last 5 average under 0.9   0.1 HBAR per payment, 0.5 HBAR a day
//   Trusted    3+ rounds, last 5 average ≥ 0.9  0.5 HBAR per payment, 2 HBAR a day
//   Proven     8+ rounds, last 10 average ≥ 0.95 and no failure in them   2 HBAR per payment, 5 HBAR a day
// A score below 0.5 in the last 3 rounds sends the agent back to Probation.

export const LEVELS = [
  { level: 0, name: "Probation", maxPerTx: 10_000_000, dailyCap: 50_000_000 },
  { level: 1, name: "Trusted", maxPerTx: 50_000_000, dailyCap: 200_000_000 },
  { level: 2, name: "Proven", maxPerTx: 200_000_000, dailyCap: 500_000_000 },
];
const FAIL = 0.5;

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const round3 = (x) => (x === null ? null : Math.round(x * 1000) / 1000);

function levelOf(scores) {
  const n = scores.length;
  const last = (k) => scores.slice(-k);
  if (n && last(3).some((s) => s < FAIL)) return 0;
  if (n >= 8 && avg(last(10)) >= 0.95 && last(10).every((s) => s >= FAIL)) return 2;
  if (n >= 3 && avg(last(5)) >= 0.9) return 1;
  return 0;
}

// The fewest rounds at full score that would take these scores up one level.
function roundsToNext(scores, level) {
  for (let k = 1; k <= 12; k++) if (levelOf([...scores, ...Array(k).fill(1)]) > level) return k;
  return null;
}

export function autonomy(scores) {
  const n = scores.length;
  const last = (k) => scores.slice(-k);
  const reputation = round3(avg(last(10)));
  const level = levelOf(scores);
  let why;
  if (n && last(3).some((s) => s < FAIL)) why = "a failed round in the last 3 cut it back";
  else if (level === 2) why = `${n} rounds, last 10 average ${round3(avg(last(10)))}`;
  else if (level === 1) why = `${n} rounds, last 5 average ${round3(avg(last(5)))}`;
  else if (n >= 3) why = `last 5 average ${round3(avg(last(5)))}, under the 0.9 that Trusted needs`;
  else why = n ? `${n} round(s) so far, Trusted needs 3` : "no rounds yet";
  const k = level === 2 ? null : roundsToNext(scores, level);
  const next = level === 2 ? "top level" : `${k} more round${k === 1 ? "" : "s"} scoring 1.0`;
  return { ...LEVELS[level], reputation, rounds: n, why, next };
}

// The desk: two jobs on the H10X Index testnet vault, each with its own record. Same thresholds as the leash, but a
// new job starts from nothing: on Probation an agent's decisions are only on paper; real trades come with the level.
//   Rebalancer  Trusted: up to 0.10% of the index per trade · Proven: up to 0.25%
//   Keeper      Trusted: up to 20 H10X per operation        · Proven: up to 40 H10X
export const DESK_JOBS = {
  rebalance: { label: "Rebalancer", limits: [null, { maxNavBps: 10 }, { maxNavBps: 25 }] },
  keeper: { label: "Keeper", limits: [null, { maxShares: 20 }, { maxShares: 40 }] },
};

export function deskAutonomy(scores, job) {
  const a = autonomy(scores);
  const limits = DESK_JOBS[job].limits;
  return { level: a.level, name: a.name, reputation: a.reputation, rounds: a.rounds, why: a.why, next: a.next, paper: !limits[a.level], limit: limits[a.level] ?? limits[1] };
}

export function deskLimitText(limit) {
  if (!limit) return "";
  if (limit.maxNavBps !== undefined) return `up to ${(limit.maxNavBps / 100).toFixed(2)}% of the index per trade`;
  return `up to ${limit.maxShares} H10X per operation`;
}

// Board messages ({ sequence, at, payer, msg }) → agents and tasks. Only messages paid by the board account count.
export function buildState(messages, { boardAccount } = {}) {
  const agents = new Map();
  const tasks = new Map();
  const desks = new Map();
  const agent = (name) => {
    if (!agents.has(name)) agents.set(name, { name, provider: null, model: null, payout: null, erc8004: null, rounds: [], company: [] });
    return agents.get(name);
  };
  for (const { msg, at, payer, sequence } of messages) {
    if (!msg || (boardAccount && payer && payer !== boardAccount)) continue;
    if (msg.type === "agent" && msg.name) {
      const a = agent(msg.name);
      for (const k of ["provider", "model", "payout", "status", "reason"]) if (msg[k]) a[k] = msg[k];
      if (msg.erc8004?.agentId !== undefined) a.erc8004 = { agentId: String(msg.erc8004.agentId), registry: msg.erc8004.registry ?? null, txId: msg.erc8004.txId ?? null };
    } else if (msg.type === "company" && msg.manager) {
      agent(msg.manager).company.push({ at, action: msg.action, verdict: msg.verdict ?? null, agent: msg.agent ?? null, to: msg.to ?? null, tinybars: msg.tinybars ?? null, txId: msg.txId ?? null, limits: msg.limits ?? null, cap: msg.cap ?? null, reasons: msg.reasons ?? null, keyX: keyX(msg.agentPubKey), confirmed: msg.confirmed ?? null, mandate: msg.mandate ?? null, before: msg.before ?? null, scheduleId: msg.scheduleId ?? null, expiresAt: msg.expiresAt ?? null, replaces: msg.replaces ?? null });
    } else if (msg.type === "desk" && msg.id) {
      desks.set(msg.id, {
        id: msg.id, at, sequence, nav: Number(msg.nav), price: Number(msg.price), premiumBps: Number(msg.premiumBps), teBps: Number(msg.teBps),
        w: msg.w ?? {}, paused: !!msg.paused, rebalancer: msg.rebalancer ?? null, code: /^[0-9a-f]{40}$/.test(msg.code ?? "") ? msg.code : null, agents: {},
      });
    } else if (["decision", "desk-score", "trade", "purchase"].includes(msg.type) && msg.desk && desks.has(msg.desk) && msg.agent) {
      const r = (desks.get(msg.desk).agents[msg.agent] ??= { agent: msg.agent, trades: [] });
      if (msg.type === "decision") Object.assign(r, { model: msg.model ?? null, rebalance: msg.rebalance ?? null, keeper: msg.keeper ?? null, ms: msg.ms ?? null, tokens: msg.tokens ?? null, error: msg.error ?? null });
      if (msg.type === "desk-score") Object.assign(r, { scores: { rebalance: msg.rebalance ?? null, keeper: msg.keeper ?? null } });
      if (msg.type === "purchase") {
        r.purchase = {
          via: msg.via ?? "x402", what: msg.what ?? null, tinybars: Number(msg.tinybars ?? 0), payTo: msg.payTo ?? null, txId: msg.txId ?? null,
          facilitator: msg.facilitator ?? null, confirmed: msg.confirmed ?? null, error: msg.error ?? null,
          ok: !msg.error && !!msg.confirmed && !msg.confirmed.problems,
        };
      }
      if (msg.type === "trade") {
        r.trades.push({
          job: msg.job, action: msg.action ?? null, sell: msg.sell ?? null, buy: msg.buy ?? null, shares: msg.shares ?? null, edge: msg.edge ?? null,
          txId: msg.txId ?? null, confirmed: msg.confirmed === true, before: msg.before ?? null, after: msg.after ?? null, note: msg.note ?? null,
        });
      }
    } else if (msg.type === "task" && msg.id) {
      tasks.set(msg.id, { id: msg.id, at, sequence, account: msg.account, timestamp: msg.timestamp, reward: Number(msg.reward ?? 0), workers: msg.workers ?? [], code: /^[0-9a-f]{40}$/.test(msg.code ?? "") ? msg.code : null, results: {} });
    } else if (msg.task && tasks.has(msg.task) && msg.agent) {
      const t = tasks.get(msg.task);
      const r = (t.results[msg.agent] ??= { agent: msg.agent });
      if (msg.type === "result") Object.assign(r, { model: msg.model, ms: msg.ms ?? null, tokens: msg.tokens ?? null, tools: msg.tools ?? null, error: msg.answer?.error ?? null });
      if (msg.type === "score") Object.assign(r, { score: Number(msg.score), passed: !!msg.passed, right: msg.right, items: msg.items });
      if (msg.type === "payment") Object.assign(r, { paid: { tinybars: Number(msg.tinybars ?? 0), txId: msg.txId ?? null, to: msg.to ?? null, confirmed: msg.confirmed ?? null, landed: msg.landed ?? null } });
      if (msg.type === "feedback") Object.assign(r, { feedback: { value: Number(msg.value) / 10 ** Number(msg.decimals ?? 0), txId: msg.txId ?? null } });
      if (msg.type === "validation") Object.assign(r, { validation: { response: Number(msg.response), txId: msg.txId ?? null, requestTx: msg.requestTx ?? null } });
    }
  }
  for (const t of tasks.values()) {
    for (const r of Object.values(t.results)) {
      const a = agent(r.agent);
      if (!a.model && r.model) a.model = r.model;
      if (typeof r.score === "number") a.rounds.push({ task: t.id, at: t.at, ...r });
    }
  }
  for (const a of agents.values()) {
    // A mandate names its agent only by public key: match it to the hire (same X coordinate), and mark re-signatures.
    const hired = new Map();
    const signed = new Set();
    for (const c of a.company) {
      if (c.action === "hire" && c.keyX) hired.set(c.keyX, c.agent);
      if (c.action === "mandate" && c.verdict === "signed") {
        if (!c.agent && c.keyX) c.agent = hired.get(c.keyX) ?? null;
        c.update = !!c.keyX && signed.has(c.keyX);
        if (c.keyX) signed.add(c.keyX);
      }
    }
    const scores = a.rounds.map((r) => r.score);
    const timed = a.rounds.filter((r) => typeof r.ms === "number");
    const counted = a.rounds.filter((r) => typeof r.tokens === "number");
    a.earned = a.rounds.reduce((s, r) => s + (r.paid?.tinybars ?? 0), 0);
    a.avgSeconds = timed.length ? round3(avg(timed.map((r) => r.ms / 1000))) : null;
    a.avgTokens = counted.length ? Math.round(avg(counted.map((r) => r.tokens))) : null;
    a.autonomy = autonomy(scores);
  }
  const deskList = [...desks.values()].sort((x, y) => (x.sequence ?? 0) - (y.sequence ?? 0));
  for (const a of agents.values()) {
    const record = (job) => deskList.map((d) => d.agents[a.name]?.scores?.[job]?.score).filter((s) => typeof s === "number");
    a.desk = { rebalance: deskAutonomy(record("rebalance"), "rebalance"), keeper: deskAutonomy(record("keeper"), "keeper") };
    const bought = deskList.map((d) => d.agents[a.name]?.purchase).filter((p) => p?.ok);
    a.x402 = { count: bought.length, tinybars: bought.reduce((s, p) => s + p.tinybars, 0) };
  }
  const order = (a) => (a.status === "retired" ? 1 : 0);
  return {
    agents: [...agents.values()].sort((x, y) => order(x) - order(y)),
    tasks: [...tasks.values()].sort((x, y) => (x.sequence ?? 0) - (y.sequence ?? 0)),
    desks: deskList,
  };
}

// First 16 hex digits of a secp256k1 public key's X coordinate, compressed (0x02/0x03…) or not (0x04…), even if cut short.
export function keyX(pub) {
  const m = /^0x0[234]([0-9a-f]{16})/i.exec(String(pub ?? ""));
  return m ? m[1].toLowerCase() : null;
}

export function decodeBase64Json(b64) {
  try {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const msg = JSON.parse(new TextDecoder().decode(bytes));
    return msg && msg.v === 1 && typeof msg.type === "string" ? msg : null;
  } catch {
    return null;
  }
}

export async function fetchBoard(mirror, topicId, fetchImpl = globalThis.fetch) {
  const out = [];
  let next = `/api/v1/topics/${topicId}/messages?order=asc&limit=100`;
  while (next) {
    const res = await fetchImpl(new URL(next, mirror).href);
    if (!res.ok) throw new Error(`Mirror node HTTP ${res.status}`);
    const page = await res.json();
    for (const m of page.messages ?? []) {
      out.push({ sequence: m.sequence_number, at: m.consensus_timestamp, payer: m.payer_account_id, msg: decodeBase64Json(m.message) });
    }
    next = page.links?.next ?? null;
  }
  return out;
}

export const hbar = (tinybars) => `${(tinybars / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 })} HBAR`;
