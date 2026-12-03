// H10X Agents panel: everything shown here is read from the board topic on the Hedera testnet mirror node.
import { buildState, fetchBoard, hbar } from "./lib/reputation.js";

const MIRROR = "https://testnet.mirrornode.hedera.com";
const BOARD = "0.0.11716719";
const BOARD_ACCOUNT = "0.0.11696126";
const HASHSCAN = "https://hashscan.io/testnet";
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

function agentCard(a) {
  const au = a.autonomy;
  return `<article class="agent">
    <header><h3>${esc(a.name)}</h3><span class="badge l${au.level}">${esc(au.name)}</span></header>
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
      <div class="muted">${esc(au.why)}. Next: ${esc(au.next)}.</div>
      <div class="muted">Paid into ${acctLink(a.payout)}</div>
    </div>
  </article>`;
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
      const paid = r.paid ? `<small>paid ${hbar(r.paid.tinybars)}${link ? ` · <a href="${link}">tx</a>` : ""}</small>` : "";
      return `<td class="cell">${score}<small>${detail}</small>${paid}</td>`;
    });
    return `<tr><td class="cell"><b>${esc(t.id)}</b><small>${when(t.at)} · reward ${hbar(t.reward)}</small></td>${cells.join("")}</tr>`;
  });
  return head + (rows.join("") || `<tr><td class="muted" colspan="${names.length + 1}">No rounds yet.</td></tr>`);
}

async function refresh() {
  const status = document.getElementById("status");
  const text = document.getElementById("status-text");
  try {
    const messages = await fetchBoard(MIRROR, BOARD);
    const { agents, tasks } = buildState(messages, { boardAccount: BOARD_ACCOUNT });
    document.getElementById("agents").innerHTML = agents.length ? agents.map(agentCard).join("") : `<p class="muted">No agents yet.</p>`;
    document.querySelector("#rounds tbody").innerHTML = roundsTable(tasks, agents);
    status.className = "status live";
    text.textContent = `Live · Hedera testnet · board ${BOARD} · ${messages.length} messages · ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    status.className = "status error";
    text.textContent = `Cannot read the board right now (${e.message}). Retrying…`;
  }
}

refresh();
setInterval(refresh, REFRESH_MS);
