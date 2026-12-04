// H10X Agents panel: everything shown here is read from the board topic on the Hedera testnet mirror node.
import { IDENTITY_REGISTRY, evmAddressOf, onChainSummary, onChainValidation } from "./lib/erc8004.js";
import { buildState, deskLimitText, fetchBoard, hbar } from "./lib/reputation.js";

const MIRROR = "https://testnet.mirrornode.hedera.com";
const BOARD = "0.0.11716719";
const BOARD_ACCOUNT = "0.0.11696126";
const HASHSCAN = "https://hashscan.io/testnet";
const REPO = "https://github.com/h10xteam/h10x-agents";
const REFRESH_MS = 20_000;

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const when = (ts) => {
  const d = new Date(Number(String(ts).split(".")[0]) * 1000);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
const txLink = (txId) => {
  const m = /^(0\.0\.\d+)@(\d+)\.(\d+)$/.exec(txId ?? "");
  return m ? `${HASHSCAN}/transaction/${m[1]}-${m[2]}-${m[3]}` : null;
};
const acctLink = (id) => (id ? `<a href="${HASHSCAN}/account/${esc(id)}">${esc(id)}</a>` : "—");

function companyLine(c) {
  const lim = (l) => (l ? `${hbar(Number(l.maxPerTx))} per payment · ${hbar(Number(l.dailyCap))} a day` : "");
  if (c.action === "hire") return `<span>Hired <b>${esc(c.agent)}</b> · may give it up to ${lim(c.cap)}</span>`;
  if (c.action === "mandate" && c.verdict === "signed") {
    const whose = c.agent ? `${esc(c.agent)}'s mandate` : "a mandate";
    return `<span>✓ ${c.update ? `Signed an update to ${whose}` : `Signed ${whose}`}: ${esc(lim(c.limits?.[0]))}</span>`;
  }
  if (c.action === "mandate" && c.verdict === "refused") return `<span class="ko-text">✗ Refused a mandate over its leash</span>`;
  if (c.action === "second-opinion") return `<span>✓ Paid ${esc(c.to)} ${hbar(Number(c.tinybars))} for confirming its answer, through ${esc(c.agent)}${proofMark(c)}</span>`;
  if (c.action === "paused") {
    return `<span class="ko-text">⏸ Stopped paying through ${esc(c.agent)}: its mandate (${esc(lim(c.mandate))}) is above what this agent may hand out now (${esc(lim(c.cap))})</span>`;
  }
  if (c.action === "allowance") return `<span>${c.verdict === "signed" ? "✓ Approved" : "✗ Refused"} an allowance to Agent Accounts</span>`;
  return "";
}

function agentCard(a) {
  const au = a.autonomy;
  return `<article class="agent">
    <header><h3>${esc(a.name)}</h3>${a.status === "retired" ? `<span class="badge retired">Retired</span>` : `<span class="badge l${au.level}">${esc(au.name)}</span>`}</header>
    ${a.status === "retired" ? `<div class="muted retired-note">Out of the rounds: ${esc(a.reason ?? "")}</div>` : ""}
    <div class="model">${esc(a.provider ?? "")} · ${esc(a.model ?? "")}</div>
    <p class="rep">${au.reputation === null ? "—" : au.reputation.toFixed(2)}<small>reputation · last ${Math.min(au.rounds, 10)} rounds</small></p>
    <div class="stats">
      <div><span>Rounds</span><br>${au.rounds}</div>
      <div><span>Earned</span><br>${hbar(a.earned)}</div>
      <div><span>Avg time</span><br>${a.avgSeconds === null ? "—" : `${a.avgSeconds.toFixed(1)} s`}</div>
      <div><span>Avg tokens</span><br>${a.avgTokens === null ? "—" : a.avgTokens.toLocaleString("en-US")}</div>
    </div>
    <div class="limit">
      <span class="muted">Earned spending limit</span>
      <b>${hbar(au.maxPerTx)} per payment · ${hbar(au.dailyCap)} a day</b>
      <div class="muted">${esc(au.why)}${a.status === "retired" ? "" : `. Next: ${esc(au.next)}`}.</div>
      <div class="muted">Paid into ${acctLink(a.payout)}</div>
    </div>
    ${a.company.length ? `<div class="chain"><span class="muted">Agent company</span>${a.company.slice(-4).map(companyLine).join("")}</div>` : ""}
    ${a.erc8004 ? `<div class="chain" data-agent="${esc(a.erc8004.agentId)}">
      <span class="muted">ERC-8004 on Hedera</span>
      <b><a href="${HASHSCAN}/contract/${IDENTITY_REGISTRY}">Agent #${esc(a.erc8004.agentId)}</a></b>
      <span class="summary muted">reading on-chain reputation…</span>
      <span class="validation muted"></span>
    </div>` : ""}
  </article>`;
}

// A payment the verifier checked against a consensus node's record (or reconciled by its used intent nonce)
function proofMark(p) {
  const c = p?.confirmed;
  if (c && !c.problems) return ` · <span class="ok-text" title="The record from consensus node ${esc(c.by)} shows this exact transfer">✓ confirmed by the network</span>`;
  if (c?.problems) return ` · <span class="ko-text" title="${esc(c.problems.join("; "))}">✗ not confirmed by the network</span>`;
  if (p?.landed) return ` · <span title="The reply was lost; Agent Accounts shows the intent nonce used">landed (${esc(p.landed)})</span>`;
  return "";
}

function roundsTable(tasks, agents) {
  const names = agents.map((a) => a.name);
  const head = `<tr><th>Task</th>${names.map((n) => `<th>${esc(n)}</th>`).join("")}</tr>`;
  const rows = [...tasks].reverse().map((t) => {
    const cells = names.map((n) => {
      const r = t.results[n];
      if (!r) return `<td class="cell muted">—</td>`;
      const ok = r.passed;
      const score = typeof r.score === "number" ? `<span class="score ${ok ? "ok" : "ko"}">${ok ? "✓" : "✗"} ${r.score}</span>` : `<span class="muted">no score</span>`;
      const detail = r.error ? esc(r.error) : [r.ms ? `${(r.ms / 1000).toFixed(1)} s` : null, r.tokens ? `${r.tokens.toLocaleString("en-US")} tokens` : null].filter(Boolean).join(" · ");
      const link = r.paid ? txLink(r.paid.txId) : null;
      const paid = r.paid ? `<small>paid ${hbar(r.paid.tinybars)}${link ? ` · <a href="${link}">tx</a>` : ""}${proofMark(r.paid)}</small>` : "";
      const fbLink = r.feedback ? txLink(r.feedback.txId) : null;
      const onchain = r.feedback ? `<small>ERC-8004 ${r.feedback.value.toFixed(2)}${fbLink ? ` · <a href="${fbLink}">tx</a>` : ""}</small>` : "";
      const vReq = r.validation ? txLink(r.validation.requestTx) : null;
      const vRes = r.validation ? txLink(r.validation.txId) : null;
      const validated = r.validation
        ? `<small>validated ${r.validation.response}/100${vReq ? ` · <a href="${vReq}">asked</a>` : ""}${vRes ? ` · <a href="${vRes}">answered</a>` : ""}</small>`
        : "";
      return `<td class="cell">${score}<small>${detail}</small>${paid}${onchain}${validated}</td>`;
    });
    const code = t.code ? `<small>scored by code <a href="${REPO}/commit/${esc(t.code)}">${esc(t.code.slice(0, 7))}</a></small>` : "";
    return `<tr><td class="cell"><b>${esc(t.id)}</b><small>${when(t.at)} · reward ${hbar(t.reward)}</small>${code}</td>${cells.join("")}</tr>`;
  });
  return head + (rows.join("") || `<tr><td class="muted" colspan="${names.length + 1}">No rounds yet.</td></tr>`);
}

// The desk: the latest view of the vault and the pool, each agent's level per job, and every desk round
const signedPct = (bps) => `${bps >= 0 ? "+" : ""}${(bps / 100).toFixed(2)}%`;
const deskBadge = (label, a) =>
  `<span class="desk-job"><span class="muted">${label}</span> <span class="badge l${a.level}">${esc(a.name)}</span> <small class="muted">${a.paper ? "on paper" : esc(deskLimitText(a.limit))} · ${a.rounds} decision(s)</small></span>`;

function deskNow(desks, agents) {
  const d = desks.at(-1);
  if (!d) return `<p class="muted">No desk rounds yet.</p>`;
  const rows = Object.entries(d.w)
    .map(([sym, [w, t]]) => {
      const dev = (w - t) / 100;
      const cls = Math.abs(dev) < 0.5 ? "" : dev > 0 ? "warn-text" : "ko-text";
      return `<tr><td>${esc(sym)}</td><td>${(w / 100).toFixed(2)}%</td><td class="muted">${(t / 100).toFixed(2)}%</td><td class="${cls}">${dev >= 0 ? "+" : ""}${dev.toFixed(2)}</td></tr>`;
    })
    .join("");
  const levels = agents
    .filter((a) => a.status !== "retired" && desks.some((x) => x.agents[a.name]))
    .map((a) => `<div class="desk-agent"><b>${esc(a.name)}</b>${deskBadge("Rebalancer", a.desk.rebalance)}${deskBadge("Keeper", a.desk.keeper)}</div>`)
    .join("");
  return `<div class="desk-figures">
      <div><span class="muted">NAV</span><b>${d.nav.toFixed(4)}</b><small>tWHBAR per H10X, at the pools' mid prices</small></div>
      <div><span class="muted">H10X in its pool</span><b>${d.price.toFixed(4)}</b><small>${signedPct(d.premiumBps)} against NAV</small></div>
      <div><span class="muted">Off target</span><b>${(d.teBps / 100).toFixed(2)}</b><small>points from the target weights</small></div>
    </div>
    <div class="desk-grid">
      <div class="table-wrap"><table class="weights"><tr><th>Component</th><th>Weight</th><th>Target</th><th>Points</th></tr>${rows}</table></div>
      <div class="desk-levels">${levels || `<p class="muted">No decisions yet.</p>`}</div>
    </div>`;
}

function deskDecision(job, dec, sc) {
  if (!dec) return "";
  const what =
    dec.action === "trade" ? `${esc(dec.sell)} → ${esc(dec.buy)}, ${Math.round(dec.value)} tWHBAR`
    : dec.action === "issue_and_sell" ? `issue and sell ${esc(dec.shares)} H10X`
    : dec.action === "buy_and_redeem" ? `buy and redeem ${esc(dec.shares)} H10X`
    : esc(dec.action);
  const mode = sc?.mode === "real" ? `<span class="ok-text">real</span>` : `<span class="muted" title="${esc(sc?.why ?? "")}">paper${sc?.why ? ` (${esc(sc.why)})` : ""}</span>`;
  const score = sc && typeof sc.score === "number" ? `<span class="score ${sc.score >= 0.9 ? "ok" : sc.score < 0.5 ? "ko" : ""}">${sc.score.toFixed(2)}</span> ${mode}` : `<span class="muted">not scored</span>`;
  return `<div class="desk-dec"><span class="muted">${job}</span> ${what} · ${score}${dec.why ? `<small>“${esc(dec.why)}”</small>` : ""}${sc?.note ? `<small>${esc(sc.note)}</small>` : ""}</div>`;
}

function tradeLine(t) {
  const l = txLink(t.txId);
  const mark = t.confirmed ? `<span class="ok-text" title="Status SUCCESS in a consensus node's record">✓ confirmed by the network</span>` : `<span class="ko-text">✗ failed</span>`;
  const what =
    t.job === "rebalance"
      ? `Traded ${esc(t.sell ?? "")} → ${esc(t.buy ?? "")}${t.before && t.after ? `: off target ${(t.before.teBps / 100).toFixed(2)} → ${(t.after.teBps / 100).toFixed(2)}` : ""}`
      : `${t.action === "buy_and_redeem" ? "Bought and redeemed" : "Issued and sold"} ${esc(t.shares ?? "")} H10X${typeof t.edge === "number" ? `: ${t.edge >= 0 ? "+" : ""}${t.edge.toFixed(2)} tWHBAR after gas` : ""}${t.before && t.after ? ` · premium ${signedPct(t.before.premiumBps)} → ${signedPct(t.after.premiumBps)}` : ""}`;
  return `<div class="desk-trade">${what} · ${mark}${l ? ` · <a href="${l}">tx</a>` : ""}</div>`;
}

function deskRoundsTable(desks, agents) {
  const names = agents.filter((a) => a.status !== "retired" && desks.some((d) => d.agents[a.name])).map((a) => a.name);
  const head = `<tr><th>Desk</th>${names.map((n) => `<th>${esc(n)}</th>`).join("")}</tr>`;
  const rows = [...desks].reverse().slice(0, 24).map((d) => {
    const cells = names.map((n) => {
      const r = d.agents[n];
      if (!r) return `<td class="cell muted">—</td>`;
      if (r.error && !r.rebalance) return `<td class="cell"><span class="ko-text">✗</span> <small>${esc(r.error)}</small></td>`;
      const trades = (r.trades ?? []).map(tradeLine).join("");
      return `<td class="cell">${deskDecision("Rebalance:", r.rebalance, r.scores?.rebalance)}${deskDecision("Keeper:", r.keeper, r.scores?.keeper)}${trades}</td>`;
    });
    const code = d.code ? `<small>scored by code <a href="${REPO}/commit/${esc(d.code)}">${esc(d.code.slice(0, 7))}</a></small>` : "";
    return `<tr><td class="cell"><b>${esc(d.id)}</b><small>${when(d.at)}</small><small>NAV ${d.nav.toFixed(4)} · pool ${signedPct(d.premiumBps)} · off target ${(d.teBps / 100).toFixed(2)}</small>${code}</td>${cells.join("")}</tr>`;
  });
  return head + (rows.join("") || `<tr><td class="muted" colspan="${names.length + 1}">No desk rounds yet.</td></tr>`);
}

async function refresh() {
  const status = document.getElementById("status");
  const text = document.getElementById("status-text");
  try {
    const messages = await fetchBoard(MIRROR, BOARD);
    const { agents, tasks, desks } = buildState(messages, { boardAccount: BOARD_ACCOUNT });
    document.getElementById("agents").innerHTML = agents.length ? agents.map(agentCard).join("") : `<p class="muted">No agents yet.</p>`;
    document.getElementById("desk-now").innerHTML = deskNow(desks, agents);
    document.querySelector("#desk-rounds tbody").innerHTML = deskRoundsTable(desks, agents);
    document.querySelector("#rounds tbody").innerHTML = roundsTable(tasks, agents);
    status.className = "status live";
    fillOnChain();
    text.textContent = `Live · Hedera testnet · board ${BOARD} · ${messages.length} messages · ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    status.className = "status error";
    text.textContent = `Cannot read the board right now (${e.message}). Retrying…`;
  }
}

// On-chain reputation (ERC-8004 getSummary, feedback given by the verifier = the board account)
let verifierEvm = null;
async function fillOnChain() {
  const boxes = document.querySelectorAll(".chain[data-agent]");
  if (!boxes.length) return;
  try {
    verifierEvm ??= await evmAddressOf(MIRROR, BOARD_ACCOUNT);
  } catch {
    return;
  }
  for (const box of boxes) {
    const out = box.querySelector(".summary");
    try {
      const s = await onChainSummary(MIRROR, box.dataset.agent, verifierEvm);
      out.textContent = s && s.count ? `reputation ${s.value.toFixed(2)} · ${s.count} feedback(s) from the H10X verifier` : "no on-chain feedback yet";
    } catch {
      out.textContent = "on-chain reputation unavailable right now";
    }
    const val = box.querySelector(".validation");
    try {
      const v = await onChainValidation(MIRROR, box.dataset.agent, verifierEvm);
      val.textContent = v && v.count ? `validated ${v.count} time(s) by the H10X verifier · average ${v.average}/100` : "";
    } catch {
      val.textContent = "";
    }
  }
}

refresh();
setInterval(refresh, REFRESH_MS);
