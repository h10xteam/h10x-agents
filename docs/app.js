// H10X Agents panel: everything shown here is read from the board topic on the Hedera testnet mirror node.
import { IDENTITY_REGISTRY, evmAddressOf, onChainSummary, onChainValidation } from "./lib/erc8004.js?v=33";
import { DESK_JOBS, LEVELS, buildState, deskLimitText, fetchBoard, hbar } from "./lib/reputation.js?v=33";

const MIRROR = "https://testnet.mirrornode.hedera.com";
const BOARD = "0.0.11716719";
const BOARD_ACCOUNT = "0.0.11696126";
const HASHSCAN = "https://hashscan.io/testnet";
const REPO = "https://github.com/h10xteam/h10x-agents";
const REFRESH_MS = 20_000;
const RECENT_ROUNDS = 8;

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const when = (ts) =>
  new Date(Number(String(ts).split(".")[0]) * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const txLink = (txId) => {
  const m = /^(0\.0\.\d+)@(\d+)\.(\d+)$/.exec(txId ?? "");
  return m ? `${HASHSCAN}/transaction/${m[1]}-${m[2]}-${m[3]}` : null;
};
const acctLink = (id) => (id ? `<a href="${HASHSCAN}/account/${esc(id)}">${esc(id)}</a>` : "—");
const signedPct = (bps) => `${bps >= 0 ? "+" : ""}${(bps / 100).toFixed(2)}%`;
const hb = (tinybars) => hbar(Number(tinybars ?? 0));
const short = (name) => String(name ?? "").replace(/^Worker-/, "");
const LEVEL_RULE = ["new, a failed round in the last 3, or a last-5 average under 0.9", "3+ scores, last 5 average ≥ 0.9", "8+ scores, last 10 average ≥ 0.95"];

// Avatars: one colour per agent, in board order; retired agents greyed out.
let palette = new Map();
const avatar = (name, retired = false, size = "") =>
  `<span class="av ${size} ${retired ? "off" : `av-${palette.get(name) ?? 3}`}" aria-hidden="true">${esc(short(name).charAt(0).toUpperCase())}</span>`;
// The board keeps 120 characters of each reason: close a cut-off one with an ellipsis.
const said = (why) => {
  const t = String(why ?? "").trim().replace(/[,;:(\s]+$/, "");
  return /[.!?)%]$/.test(t) ? t : `${t}…`;
};
const levelPill = (au) => `<span class="pill lv${au.level}">${esc(au.name)}</span>`;
const scoreBox = (s) => {
  if (typeof s !== "number") return `<span class="score">—</span>`;
  return `<span class="score ${s >= 0.9 ? "good" : s >= 0.5 ? "mid" : "bad"}">${s.toFixed(2)}</span>`;
};

// ── Totals for the masthead ──
function totals({ agents, tasks, desks }) {
  let paid = 0;
  let confirmed = 0;
  let erc = 0;
  for (const t of tasks) {
    for (const r of Object.values(t.results)) {
      if (r.paid) paid += r.paid.tinybars;
      if (r.paid?.confirmed && !r.paid.confirmed.problems) confirmed++;
      if (r.feedback) erc++;
      if (r.validation) erc++;
    }
  }
  for (const a of agents) {
    for (const c of a.company) {
      if (c.action === "second-opinion") paid += Number(c.tinybars ?? 0);
      if (c.confirmed && !c.confirmed.problems) confirmed++;
    }
  }
  let decisions = 0;
  let trades = 0;
  let bought = 0;
  let spent = 0;
  for (const d of desks) {
    for (const r of Object.values(d.agents)) {
      decisions += (r.rebalance ? 1 : 0) + (r.keeper ? 1 : 0);
      for (const t of r.trades ?? []) if (t.confirmed) (trades++, confirmed++);
      if (r.purchase?.ok) (bought++, (spent += r.purchase.tinybars), confirmed++);
    }
  }
  const tile = (k, v) => `<div class="tile"><dt>${k}</dt><dd>${v}</dd></div>`;
  return [
    tile("Rounds measured", tasks.length),
    tile("Paid on proof", hb(paid)),
    tile("Confirmed by a consensus node", confirmed),
    tile("ERC-8004 records", erc),
    tile("Desk decisions", decisions),
    tile("Real trades", trades),
    tile("Bought over x402", bought ? `${bought} · ${hb(spent)}` : "—"),
    tile("Agents at work", agents.filter((a) => a.status !== "retired").length),
  ].join("");
}

// ── The ladder: payments, rebalancer and keeper × Probation, Trusted, Proven ──
function holderOf(desks, job) {
  for (const d of [...desks].reverse()) {
    for (const r of Object.values(d.agents)) {
      const m = /^(.+) holds this job$/.exec(r.scores?.[job]?.why ?? "");
      if (m) return m[1];
    }
  }
  return null;
}

function ladder({ agents, desks }) {
  const active = agents.filter((a) => a.status !== "retired");
  const onDesk = active.filter((a) => desks.some((d) => d.agents[a.name]));
  const holders = { rebalance: holderOf(desks, "rebalance"), keeper: holderOf(desks, "keeper") };
  const tracks = [
    { key: "pay", title: "Payments", sub: "what it may spend through Agent Accounts", who: active.filter((a) => a.autonomy.rounds), au: (a) => a.autonomy,
      lim: (l) => `${hb(LEVELS[l].maxPerTx)} per payment · ${hb(LEVELS[l].dailyCap)} a day` },
    { key: "rebalance", title: "Rebalancer", sub: "trades that bring the vault back to its targets", who: onDesk, au: (a) => a.desk.rebalance,
      lim: (l) => (DESK_JOBS.rebalance.limits[l] ? deskLimitText(DESK_JOBS.rebalance.limits[l]) : "on paper") },
    { key: "keeper", title: "Keeper", sub: "issue and sell, or buy and redeem, to keep H10X near its backing", who: onDesk, au: (a) => a.desk.keeper,
      lim: (l) => (DESK_JOBS.keeper.limits[l] ? deskLimitText(DESK_JOBS.keeper.limits[l]) : "on paper") },
  ];
  const head = `<div class="ladder-row ladder-head"><div><span class="small">Job</span></div>${LEVELS.map(
    (l) => `<div><span class="lv-name"><span class="pill lv${l.level}">${l.name}</span></span><span class="lv-rule">${LEVEL_RULE[l.level]}</span></div>`,
  ).join("")}</div>`;
  const rows = tracks.map((t) => {
    const cells = LEVELS.map((l) => {
      const here = t.who.filter((a) => t.au(a).level === l.level);
      const chips = here
        .map((a) => {
          const holds = holders[t.key] === a.name ? ` <small>holds the role</small>` : "";
          return `<span class="chip" title="${esc(t.key === "pay" ? t.au(a).why : t.au(a).why.replace(/round/g, "decision"))}">${avatar(a.name)}${esc(a.name)}${holds}</span>`;
        })
        .join("");
      return `<div class="${here.length ? "here" : "empty"}"><span class="pill lv${l.level} lv-mobile">${l.name}</span><span class="cell-lim ${l.level ? "" : "paper"}">${esc(t.lim(l.level))}</span><div class="chips">${chips}</div></div>`;
    });
    return `<div class="ladder-row"><div class="job"><b>${t.title}</b><span>${esc(t.sub)}</span></div>${cells.join("")}</div>`;
  });
  const next = [];
  for (const t of tracks) {
    for (const a of t.who) {
      const au = t.au(a);
      if (au.level === 2) continue;
      if (t.key !== "pay" && holders[t.key] && holders[t.key] !== a.name) continue;
      const step = t.key === "pay" ? au.next : au.next.replace(/round/g, "decision");
      next.push(`<li><b>${esc(a.name)}</b> · ${t.title.toLowerCase()}: ${au.level === 0 && t.key !== "pay" ? "real trades after " : "next level after "}${esc(step)}</li>`);
    }
  }
  return { grid: head + rows.join(""), next: next.join("") };
}

// ── Agent cards ──
function sparkline(scores) {
  const s = scores.slice(-24);
  if (!s.length) return "";
  const w = 150;
  const h = 40;
  const bw = w / 24;
  const bars = s
    .map((x, i) => {
      const bh = Math.max(3, x * (h - 2));
      const c = x >= 0.9 ? "#66df9c" : x >= 0.5 ? "#e0a458" : "#f2937f";
      return `<rect x="${(i * bw + 1).toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" fill="${c}"/>`;
    })
    .join("");
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Last ${s.length} scores">${bars}</svg>`;
}

function companyLine(c) {
  const lim = (l) => (l ? `${hb(l.maxPerTx)} per payment · ${hb(l.dailyCap)} a day` : "");
  const proof = c.confirmed && !c.confirmed.problems ? " · ✓ confirmed by the network" : "";
  if (c.action === "hire") return { ok: true, html: `Hired <b>${esc(c.agent)}</b>, and may give it up to ${esc(lim(c.cap))}` };
  if (c.action === "mandate" && c.verdict === "signed")
    return { ok: true, html: `${c.update ? "Signed an update to" : "Signed"} ${esc(c.agent ?? "a")}'s mandate: ${esc(lim(c.limits?.[0]))}` };
  if (c.action === "mandate" && c.verdict === "refused") return { ok: false, html: `Refused a mandate over its leash` };
  if (c.action === "allowance") return { ok: c.verdict === "signed", html: `${c.verdict === "signed" ? "Approved" : "Refused"} an allowance to Agent Accounts` };
  if (c.action === "paused") return { ok: false, html: `Stopped paying through ${esc(c.agent)}: its mandate is above what this agent may hand out now` };
  if (c.action === "expiry" && c.verdict === "test")
    return { ok: true, html: `Short test of its budget's expiry: set to 0 by the network ${esc(when(c.expiresAt))}, no one signing at that time · <a href="${HASHSCAN}/schedule/${esc(c.scheduleId)}">schedule</a>` };
  if (c.action === "second-opinion") {
    const l = txLink(c.txId);
    return { ok: true, html: `Paid ${esc(c.to)} ${hb(c.tinybars)} through ${esc(c.agent)} for confirming its answer${proof}${l ? ` · <a href="${l}">tx</a>` : ""}` };
  }
  return null;
}

// The budget's scheduled expiry: the network sets it to 0 at that time unless a passed round moves it forward
function expiryNote(x, short = false) {
  if (!x?.scheduleId || !x.expiresAt) return "";
  const link = `<a href="${HASHSCAN}/schedule/${esc(x.scheduleId)}">schedule</a>`;
  const due = Number(String(x.expiresAt).split(".")[0]) * 1000;
  if (due <= Date.now()) return ` · set to close ${esc(when(x.expiresAt))} by the network (${link})`;
  return short ? ` · closes ${esc(when(x.expiresAt))} unless re-earned (${link})` : `. It closes on its own ${esc(when(x.expiresAt))} unless re-earned in a passed round (${link})`;
}

// The manager's latest budget change at Agent Accounts, kept at the top of its company feed
function budgetNow(c, x) {
  const l = txLink(c.txId);
  const proof = c.confirmed && !c.confirmed.problems ? " · ✓ confirmed by the network" : "";
  const from = c.before !== null && c.before !== undefined ? ` from ${hb(c.before)}` : "";
  return {
    ok: c.verdict !== "cut",
    html: `Budget for ${esc(c.agent ?? "its hires")} at Agent Accounts: <b>${hb(c.tinybars)}</b>${c.cap?.level ? ` (${esc(c.cap.level)})` : ""}, ${c.verdict === "cut" ? "cut" : "refilled"}${from} with its own key · ${esc(when(c.at))}${proof}${l ? ` · <a href="${l}">tx</a>` : ""}${expiryNote(x)}`,
  };
}

// The credit report: each agent's record, its rating and what that rating lets it spend, all from the board
function creditTable(agents) {
  if (!agents.length) return `<tr><td class="small">No agents yet.</td></tr>`;
  const head = `<tr><th>Agent</th><th>Rating</th><th>Record</th><th>May spend through Agent Accounts</th><th>Budget for its hires, on chain</th></tr>`;
  const rows = agents.map((a) => {
    const au = a.autonomy;
    const retired = a.status === "retired";
    const passed = a.rounds.filter((r) => (typeof r.passed === "boolean" ? r.passed : r.score >= 0.9)).length;
    const failed = a.rounds.filter((r) => r.score < 0.5).length;
    const b = [...a.company].reverse().find((c) => c.action === "budget");
    const x = [...a.company].reverse().find((c) => c.action === "expiry");
    const l = b ? txLink(b.txId) : null;
    const budget = b ? `${hb(b.tinybars)}${b.agent ? ` <small>for ${esc(b.agent)} · ${b.verdict === "cut" ? "cut" : "refilled"} ${esc(when(b.at))}${l ? ` · <a href="${l}">tx</a>` : ""}${expiryNote(x, true)}</small>` : ""}` : "—";
    return `<tr><td>${avatar(a.name, retired)} ${esc(a.name)}</td>
      <td>${retired ? `<span class="pill">Retired</span><small>record kept</small>` : levelPill(au)}</td>
      <td>${au.rounds} measured rounds<small>${passed} passed · ${failed} failed</small></td>
      <td>${retired ? "—" : `${hb(au.maxPerTx)} per payment · ${hb(au.dailyCap)} a day`}</td><td>${retired ? "—" : budget}</td></tr>`;
  });
  return head + rows.join("");
}

function agentCard(a) {
  const au = a.autonomy;
  const retired = a.status === "retired";
  const scores = a.rounds.map((r) => r.score);
  const budget = [...a.company].reverse().find((c) => c.action === "budget");
  const expiry = [...a.company].reverse().find((c) => c.action === "expiry");
  const company = [...(budget ? [budgetNow(budget, expiry)] : []), ...a.company.filter((c) => c.action !== "budget").map(companyLine).filter(Boolean).slice(-3).reverse()];
  const opinions = a.company.filter((c) => c.action === "second-opinion");
  const tile = (k, v) => `<div class="tile"><dt>${k}</dt><dd>${v}</dd></div>`;
  const deskJob = (label, d) =>
    `<span class="pill lv${d.level}" title="${esc(d.why.replace(/round/g, "decision"))}">${label}: ${esc(d.name)}${d.paper ? " · paper" : ""}</span>`;
  return `<article class="card agent ${retired ? "retired" : ""}">
    <div class="agent-top">${avatar(a.name, retired, "lg")}<div><h3>${esc(a.name)}</h3><span class="small">${esc(a.model ?? a.provider ?? "")}</span></div>
      ${retired ? `<span class="pill">Retired</span>` : levelPill(au)}</div>
    ${retired ? `<p class="small">Out of the rounds: ${esc(a.reason ?? "")}.</p>` : ""}
    <div class="rep-row"><div><span class="rep">${au.reputation === null ? "—" : au.reputation.toFixed(2)}</span><span class="small">reputation · last ${Math.min(au.rounds, 10)} scores</span></div>${sparkline(scores)}</div>
    <dl class="tiles">
      ${tile("Rounds", au.rounds)}
      ${tile("Earned", hb(a.earned))}
      ${tile("Avg time", a.avgSeconds === null ? "—" : `${a.avgSeconds.toFixed(1)} s`)}
      ${tile("Avg tokens", a.avgTokens === null ? "—" : a.avgTokens.toLocaleString("en-US"))}
    </dl>
    ${retired ? "" : `<div class="agent-block"><span class="k">Earned spending limit</span><span class="limit-big">${hb(au.maxPerTx)} per payment · ${hb(au.dailyCap)} a day</span>
      <span class="small">${esc(au.why)}. Next: ${esc(au.next)}. Paid into ${acctLink(a.payout)}.</span></div>`}
    ${!retired && (a.desk.rebalance.rounds || a.desk.keeper.rounds) ? `<div class="agent-block"><span class="k">At the desk</span><div class="jobs">${deskJob("Rebalancer", a.desk.rebalance)}${deskJob("Keeper", a.desk.keeper)}</div>${a.x402?.count ? `<span class="small">Bought ${a.x402.count} desk brief(s) over x402 for ${hb(a.x402.tinybars)}, from what it earned.</span>` : ""}</div>` : ""}
    ${company.length ? `<div class="agent-block"><span class="k">Agent company${opinions.length ? ` · ${opinions.length} second opinions paid` : ""}</span>
      <ul class="feed">${company.map((c) => `<li class="${c.ok ? "ok-item" : "ko-item"}">${c.html}</li>`).join("")}</ul></div>` : ""}
    ${a.erc8004 ? `<div class="agent-block erc" data-agent="${esc(a.erc8004.agentId)}"><span class="k">ERC-8004 on Hedera · <a href="${HASHSCAN}/contract/${IDENTITY_REGISTRY}">agent #${esc(a.erc8004.agentId)}</a></span>
      <span class="small summary">reading on-chain reputation…</span><span class="small validation"></span><span class="small execution"></span></div>` : ""}
  </article>`;
}

// ── The desk ──
function deskFigures(d) {
  const p = d.premiumBps;
  const span = 300; // ±3% shown
  const clamp = Math.max(-span, Math.min(span, p));
  const left = 50 + Math.min(0, clamp) / span * 50;
  const width = Math.abs(clamp) / span * 50;
  return `<div class="tile"><span class="k">NAV per H10X</span><span class="v">${d.nav.toFixed(4)}</span><span class="s">tWHBAR of backing, at the pools' mid prices</span></div>
    <div class="tile"><span class="k">H10X in its SaucerSwap pool</span><span class="v">${d.price.toFixed(4)}</span><span class="s"><b class="${Math.abs(p) < 50 ? "ok" : "warn"}">${signedPct(p)}</b> against NAV · ${p > 0 ? "issue and sell pays" : p < 0 ? "buy and redeem pays" : "at NAV"} before fees and gas</span>
      <div class="premium-bar" aria-hidden="true"><i style="left:50%"></i><b style="left:${left}%;width:${width}%;background:${Math.abs(p) < 50 ? "var(--mint)" : "var(--warn)"}"></b></div></div>
    <div class="tile"><span class="k">Off target</span><span class="v">${(d.teBps / 100).toFixed(2)}</span><span class="s">points from the target weights; under 1 point, holding is right</span></div>`;
}

function weights(d) {
  const rows = Object.entries(d.w);
  if (!rows.length) return `<p class="small">No weights in this desk round.</p>`;
  const max = Math.max(...rows.flat(2).filter((x) => typeof x === "number")) * 1.12;
  const body = rows
    .map(([sym, [w, t]]) => {
      const dev = (w - t) / 100;
      const cls = Math.abs(dev) < 0.5 ? "near" : dev > 0 ? "over" : "under";
      const txt = Math.abs(dev) < 0.5 ? "ok" : dev > 0 ? "warn" : "ko";
      return `<div class="w-row" title="${esc(sym)}: ${(w / 100).toFixed(2)}% now, ${(t / 100).toFixed(2)}% target">
        <span class="w-sym">${esc(sym)}</span>
        <div class="w-track"><div class="w-fill ${cls}" style="width:${((w / max) * 100).toFixed(2)}%"></div><div class="w-target" style="left:${((t / max) * 100).toFixed(2)}%"></div></div>
        <span class="w-dev ${txt}">${dev >= 0 ? "+" : ""}${dev.toFixed(2)}</span></div>`;
    })
    .join("");
  return `${body}<div class="w-legend"><span><i style="background:var(--warn)"></i>over target</span><span><i style="background:var(--down)"></i>under target</span><span><i style="background:var(--mint)"></i>within 0.5 points</span><span><i class="tick"></i>target weight</span></div>`;
}

function decisionText(job, dec) {
  if (!dec) return "—";
  if (dec.action === "trade") return `Sell ${esc(dec.sell)} → buy ${esc(dec.buy)}, ${Math.round(dec.value)} tWHBAR`;
  if (dec.action === "issue_and_sell") return `Issue and sell ${esc(dec.shares)} H10X`;
  if (dec.action === "buy_and_redeem") return `Buy and redeem ${esc(dec.shares)} H10X`;
  if (dec.action === "hold") return "Hold";
  return esc(dec.action);
}

function decisionRow(label, job, dec, sc) {
  const mode = sc?.mode === "real" ? `<span class="pill is-real">real</span>` : `<span class="pill is-paper" title="${esc(sc?.why ?? "")}">paper</span>`;
  const paperWhy = sc && sc.mode !== "real" && sc.why ? ` · paper: ${esc(sc.why)}` : "";
  return `<div class="dec"><span class="job-k">${label}</span>
    <div><span class="what">${decisionText(job, dec)}</span>${dec?.why ? `<span class="why">“${esc(said(dec.why))}”</span>` : ""}${sc?.note ? `<span class="note">Verifier: ${esc(sc.note)}${paperWhy}</span>` : ""}</div>
    <div class="side">${scoreBox(sc?.score)}${sc ? mode : ""}</div></div>`;
}

// What the agent paid for the brief it decided on: x402, from its own account, confirmed by a consensus node.
function purchaseLine(p) {
  if (!p) return "";
  const l = txLink(p.txId);
  if (!p.ok) return `<div class="buy ko-line"><span class="pill is-down">x402</span><span>Could not buy the desk brief${p.error ? `: ${esc(p.error)}` : ""}. Its trades stay on paper this hour.</span></div>`;
  return `<div class="buy"><span class="pill is-active">x402</span><span>Paid ${hb(p.tinybars)} from its own account for the desk brief · settled by ${esc(p.facilitator ?? "the facilitator")} · <span class="ok" title="The record from consensus node ${esc(p.confirmed?.by ?? "")} shows this exact transfer">✓ confirmed by the network</span>${l ? ` · <a href="${l}">tx</a>` : ""}</span></div>`;
}

function decisions(d, agents) {
  const byName = new Map(agents.map((a) => [a.name, a]));
  const rows = Object.values(d.agents)
    .filter((r) => byName.get(r.agent)?.status !== "retired")
    .map((r) => {
      if (r.error && !r.rebalance) return `<div class="dec-agent"><div class="dec-who">${avatar(r.agent)}<b>${esc(r.agent)}</b></div><p class="ko">✗ ${esc(r.error)}</p></div>`;
      return `<div class="dec-agent"><div class="dec-who">${avatar(r.agent)}<b>${esc(r.agent)}</b><span class="small">${esc(r.model ?? "")}</span></div>
        ${purchaseLine(r.purchase)}
        ${decisionRow("Rebalance", "rebalance", r.rebalance, r.scores?.rebalance)}${decisionRow("Keeper", "keeper", r.keeper, r.scores?.keeper)}</div>`;
    });
  return rows.join("") || `<p class="small">No decisions in this desk round yet.</p>`;
}

function tradeRow(t) {
  const l = txLink(t.txId);
  const ok = t.confirmed;
  const what =
    t.job === "rebalance"
      ? `Rebalanced: sold ${esc(t.sell ?? "")} → bought ${esc(t.buy ?? "")}`
      : `${t.action === "buy_and_redeem" ? "Bought and redeemed" : "Issued and sold"} ${esc(t.shares ?? "")} H10X`;
  const effect =
    t.job === "rebalance"
      ? t.before && t.after ? `off target ${(t.before.teBps / 100).toFixed(2)} → ${(t.after.teBps / 100).toFixed(2)} points` : ""
      : [typeof t.edge === "number" ? `${t.edge >= 0 ? "+" : ""}${t.edge.toFixed(2)} tWHBAR after gas` : "", t.before && t.after ? `premium ${signedPct(t.before.premiumBps)} → ${signedPct(t.after.premiumBps)}` : ""]
          .filter(Boolean)
          .join(" · ");
  return `<div class="trade">${avatar(t.agent)}<div><span class="what">${what}</span><span class="small">${esc(t.agent)} · ${when(t.at)}${effect ? ` · ${effect}` : ""}${t.note ? ` · ${esc(t.note)}` : ""}</span></div>
    <div>${ok ? `<span class="pill is-active" title="Status SUCCESS in a consensus node's record">✓ confirmed</span>` : `<span class="pill is-down">✗ failed</span>`}${l ? ` <a class="small" href="${l}">tx ↗</a>` : ""}</div></div>`;
}

function trades({ desks, agents }) {
  const all = [];
  for (const d of desks) for (const r of Object.values(d.agents)) for (const t of r.trades ?? []) all.push({ ...t, agent: r.agent, at: d.at });
  if (all.length) return all.reverse().slice(0, 12).map(tradeRow).join("");
  const steps = [];
  for (const job of ["rebalance", "keeper"]) {
    const name = holderOf(desks, job);
    const a = agents.find((x) => x.name === name);
    if (!a) continue;
    const au = a.desk[job];
    const step = au.level ? "it can trade now; the next desk round trades if its decision scores well" : `real trades after ${au.next.replace(/round/g, "decision")}`;
    steps.push(`<li><b>${esc(a.name)}</b>, ${job === "rebalance" ? "rebalancer" : "keeper"} (${esc(au.name)}): ${esc(step)}</li>`);
  }
  return `<div class="empty">No real trades yet. Each agent trades for real once it reaches Trusted in its job, and only when its decision scores at least 0.6.${steps.length ? `<ul>${steps.join("")}</ul>` : ""}</div>`;
}

function deskRoundsTable(desks, agents) {
  const names = agents.filter((a) => a.status !== "retired" && desks.some((d) => d.agents[a.name])).map((a) => a.name);
  const head = `<tr><th>Desk</th><th>Index</th>${names.map((n) => `<th>${esc(n)}</th>`).join("")}</tr>`;
  const mark = (sc) => (sc ? `${scoreBox(sc.score)} <small>${sc.mode === "real" ? "real" : "paper"}</small>` : `<span class="small">—</span>`);
  const rows = [...desks].reverse().map((d) => {
    const cells = names.map((n) => {
      const r = d.agents[n];
      if (!r) return `<td class="small">—</td>`;
      const tr = (r.trades ?? []).filter((t) => t.confirmed).length;
      const buy = r.purchase ? `<small class="${r.purchase.ok ? "ok" : "ko"}">${r.purchase.ok ? "✓" : "✗"} brief over x402</small>` : "";
      return `<td>${buy}<small>Rebalance</small>${mark(r.scores?.rebalance)}<small>Keeper</small>${mark(r.scores?.keeper)}${tr ? `<small class="ok">✓ ${tr} real trade(s)</small>` : ""}</td>`;
    });
    const code = d.code ? `<small>scored by <a href="${REPO}/commit/${esc(d.code)}">${esc(d.code.slice(0, 7))}</a></small>` : "";
    return `<tr><td><b>${when(d.at)}</b>${code}</td><td>NAV ${d.nav.toFixed(4)}<small>pool ${signedPct(d.premiumBps)} · off target ${(d.teBps / 100).toFixed(2)}</small></td>${cells.join("")}</tr>`;
  });
  return head + (rows.join("") || `<tr><td class="small" colspan="${names.length + 2}">No desk rounds yet.</td></tr>`);
}

// ── Rounds ──
function proofMark(p) {
  const c = p?.confirmed;
  if (c && !c.problems) return ` · <span class="ok" title="The record from consensus node ${esc(c.by)} shows this exact transfer">✓ network</span>`;
  if (c?.problems) return ` · <span class="ko" title="${esc(c.problems.join("; "))}">✗ not confirmed</span>`;
  if (p?.landed) return ` · landed`;
  return "";
}

function roundRows(tasks, names) {
  return tasks.map((t) => {
    const cells = names.map((n) => {
      const r = t.results[n];
      if (!r) return `<td class="small">—</td>`;
      const score = typeof r.score === "number" ? `<span class="score ${r.passed ? "good" : "bad"}">${r.passed ? "✓" : "✗"} ${r.score}</span>` : `<span class="small">no score</span>`;
      const detail = r.error ? `<small class="ko">${esc(String(r.error).slice(0, 60))}</small>` : `<small>${[r.ms ? `${(r.ms / 1000).toFixed(1)} s` : null, r.tokens ? `${r.tokens.toLocaleString("en-US")} tokens` : null].filter(Boolean).join(" · ")}</small>`;
      const pl = r.paid ? txLink(r.paid.txId) : null;
      const paid = r.paid ? `<small>paid ${hb(r.paid.tinybars)}${pl ? ` · <a href="${pl}">tx</a>` : ""}${proofMark(r.paid)}</small>` : "";
      const fl = r.feedback ? txLink(r.feedback.txId) : null;
      const fb = r.feedback ? `<small>ERC-8004 ${r.feedback.value.toFixed(2)}${fl ? ` · <a href="${fl}">tx</a>` : ""}${r.validation ? ` · validated ${r.validation.response}/100` : ""}</small>` : "";
      return `<td>${score}${detail}${paid}${fb}</td>`;
    });
    const code = t.code ? `<small>scored by <a href="${REPO}/commit/${esc(t.code)}">${esc(t.code.slice(0, 7))}</a></small>` : "";
    return `<tr><td><b>${when(t.at)}</b><small>reward ${hb(t.reward)}</small>${code}</td>${cells.join("")}</tr>`;
  });
}

function roundsTable(tasks, agents) {
  const names = agents.map((a) => a.name).filter((n) => tasks.some((t) => t.results[n]));
  const head = `<tr><th>Round</th>${names.map((n) => `<th>${esc(n)}</th>`).join("")}</tr>`;
  return head + (roundRows(tasks, names).join("") || `<tr><td class="small" colspan="${names.length + 1}">No rounds yet.</td></tr>`);
}

function renderRounds(tasks, agents) {
  const newest = [...tasks].reverse();
  const older = newest.slice(RECENT_ROUNDS);
  document.querySelector("#round-table tbody").innerHTML = roundsTable(newest.slice(0, RECENT_ROUNDS), agents);
  $("older-rounds").hidden = !older.length;
  document.querySelector("#round-table-old tbody").innerHTML = older.length ? roundsTable(older, agents) : "";
}

// ── Refresh ──
async function refresh() {
  const status = $("status");
  const text = $("status-text");
  try {
    const messages = await fetchBoard(MIRROR, BOARD);
    const state = buildState(messages, { boardAccount: BOARD_ACCOUNT });
    const { agents, tasks, desks } = state;
    palette = new Map(agents.map((a, i) => [a.name, i]));
    $("totals").innerHTML = totals(state);
    const lad = ladder(state);
    $("ladder").innerHTML = lad.grid;
    $("next-steps").innerHTML = lad.next;
    $("agent-cards").innerHTML = agents.length ? agents.map(agentCard).join("") : `<p class="small">No agents yet.</p>`;
    document.querySelector("#credit-table tbody").innerHTML = creditTable(agents);
    const d = desks.at(-1);
    if (d) {
      $("desk-figures").innerHTML = deskFigures(d);
      $("weights").innerHTML = weights(d);
      $("decisions").innerHTML = decisions(d, agents);
      $("desk-when").textContent = when(d.at);
    } else {
      for (const id of ["desk-figures", "weights", "decisions"]) $(id).innerHTML = `<p class="small">No desk rounds yet.</p>`;
    }
    $("trades").innerHTML = trades(state);
    document.querySelector("#desk-rounds tbody").innerHTML = deskRoundsTable(desks, agents);
    renderRounds(tasks, agents);
    status.className = "live is-on";
    text.textContent = `Live · ${messages.length} messages · ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
    fillOnChain();
  } catch (e) {
    status.className = "live is-off";
    text.textContent = `Cannot read the board (${e.message}). Retrying…`;
  }
}

// On-chain reputation (ERC-8004), as recorded by the verifier (the board account)
let verifierEvm = null;
async function fillOnChain() {
  const boxes = document.querySelectorAll(".erc[data-agent]");
  if (!boxes.length) return;
  try {
    verifierEvm ??= await evmAddressOf(MIRROR, BOARD_ACCOUNT);
  } catch {
    for (const b of boxes) b.querySelector(".summary").textContent = "on-chain reputation unavailable right now";
    return;
  }
  for (const box of boxes) {
    const id = box.dataset.agent;
    const [s, v, x] = await Promise.allSettled([
      onChainSummary(MIRROR, id, verifierEvm),
      onChainValidation(MIRROR, id, verifierEvm),
      onChainSummary(MIRROR, id, verifierEvm, "execution"),
    ]);
    box.querySelector(".summary").textContent =
      s.status === "fulfilled" ? (s.value?.count ? `Work: ${s.value.value.toFixed(2)} average over ${s.value.count} feedback records` : "Work: no on-chain feedback yet") : "on-chain reputation unavailable right now";
    box.querySelector(".validation").textContent = v.status === "fulfilled" && v.value?.count ? `Validated ${v.value.count} times · average ${v.value.average}/100` : "";
    box.querySelector(".execution").textContent = x.status === "fulfilled" && x.value?.count ? `Desk trades: ${x.value.value.toFixed(2)} average over ${x.value.count} records` : "";
  }
}

refresh();
setInterval(refresh, REFRESH_MS);
