#!/usr/bin/env node
// One round of H10X Agents:
//   1. the board publishes a task (HCS)
//   2. each worker (Claude Haiku, Claude Sonnet) does it with a mirror-node tool and its answer is published
//   3. the verifier measures every answer against the mirror node and publishes the score
//   4. workers that passed are paid from the verifier's Agent Accounts mandate (you confirm each payment), and each
//      payment is then checked against a consensus node's record of it, not taken on the relayer's word
//   5. the agent company: with --auto, the manager sets its allowance to Agent Accounts (what its hires draw from) to
//      what it has earned, and in a round it passed moves that budget's scheduled expiry forward (the network closes
//      the budget by itself if it is not re-earned); then it pays the worker that confirmed its answer, through its hire
//
//   hagente correr agents/tools/round.mjs            asks before each payment
//   hagente correr agents/tools/round.mjs --auto     pays by itself, within the autopay limits of the config
//   hagente correr agents/tools/round.mjs --no-pay   task, work and scores only

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatHbar, openAgentAccounts, parseHbar } from "../lib/agent-accounts.mjs";
import { autopayLimits, recordAutopay, spentToday, utcDay } from "../lib/autopay.mjs";
import { DIAMOND_ID, budgetApproval, budgetPlan, companyCap, decideHederaTx, expiryPlan, lastExpiry } from "../lib/agent-wallet.mjs";
import { encodeMessage, readBoard } from "../lib/board.mjs";
import {
  REPUTATION_REGISTRY,
  VALIDATION_REGISTRY,
  contractIdOf,
  evmAddressOfAccount,
  giveFeedback,
  requestValidation,
  respondValidation,
  sha256Bytes,
  toHex,
} from "../lib/erc8004.mjs";
import { loadConfig } from "../lib/config.mjs";
import { accountInfo, approveHbarAllowance, hbarAllowance, hederaClient } from "../lib/hedera.mjs";
import { extractJson, mirrorTool, runWorker } from "../lib/llm.mjs";
import { checkPayment, codeVersion } from "../lib/proof.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, needSecret, readSecret } from "../lib/secrets.mjs";
import { loadTeam } from "../lib/team.mjs";
import { SYSTEM_PROMPT, compactAnswer, consensusTimestamp, score, taskPrompt, truthAt } from "../lib/verify.mjs";
import { buildState } from "../../docs/lib/reputation.js";
import { pay } from "./pay.mjs";

const API_KEY = { anthropic: SECRET_NAMES.anthropic, gemini: SECRET_NAMES.gemini };

async function post(client, topic, msg, out) {
  let text;
  try {
    text = encodeMessage(msg);
  } catch {
    text = encodeMessage({ ...msg, answer: { truncated: true } });
  }
  const r = await client.submit(topic, text);
  out(`  board #${r.sequence} ${msg.type}`);
  return { ...r, text };
}

export async function round({
  config = loadConfig(),
  out = console.log,
  env = process.env,
  home,
  sdk,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  confirm,
  noPay = false,
  auto = false,
  payImpl = pay,
  openOptions,
  openImpl = openAgentAccounts,
  retryDelayMs = 2_000,
  readBoardImpl = readBoard,
  requestValidationImpl = requestValidation,
  readKey = (file) => fs.readFileSync(file, "utf8").trim(),
  code = codeVersion(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")),
  runWorkerImpl = runWorker,
  approveImpl = approveHbarAllowance,
  expiryImpl = null,
} = {}) {
  if (!config.board) throw new Error("Create the board first (board.mjs init)");
  const team = loadTeam(config, home);
  const reward = parseHbar(config.task.rewardHbar);
  const client = await hederaClient({ operator: config.operator, keyText: needSecret(SECRET_NAMES.hedera, env), sdk });
  // All payments of a round share one Agent Accounts session (one payments-server session, one local signer).
  // On testnet a new session opened right after a payment often hung until its 30 s timeout. A payment that
  // fails before anything was signed is tried once more, on a fresh session; one that may have been signed never is.
  let shared = null;
  const sharedOpen = async (opts) => {
    shared ??= await openImpl({ ...(opts ?? {}), log: (line) => out(line) });
    return { ...shared, close: async () => {} };
  };
  // Which agent key each mandate uses, remembered between rounds, so each payment asks about one key only.
  const hintsFile = path.join(home ?? os.homedir(), ".h10x", "mandate-keys.json");
  const readHints = () => {
    try {
      return JSON.parse(fs.readFileSync(hintsFile, "utf8"));
    } catch {
      return {};
    }
  };
  const saveHint = (mandate, did) => {
    const hints = readHints();
    if (!did || hints[mandate] === did) return;
    try {
      fs.mkdirSync(path.dirname(hintsFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(hintsFile, JSON.stringify({ ...hints, [mandate]: did }, null, 2) + "\n", { mode: 0o600 });
    } catch {
      // only a shortcut: without it the next payment asks about every key
    }
  };
  const dropShared = async () => {
    const s = shared;
    shared = null;
    if (s) await s.close().catch(() => {});
  };
  const payGuarded = async (args) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const p = await payImpl({ ...args, open: sharedOpen, openOptions, keyHint: readHints()[args.mandate] ?? null });
        if (p?.plan?.did) saveHint(args.mandate, p.plan.did);
        return p;
      } catch (e) {
        if (e?.signed !== false || attempt >= 2) throw e;
        out(`  … ${preview(e?.message ?? String(e), 120)}; nothing was signed, trying once more on a new session`);
        await dropShared();
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  };

  // Don't take the relayer's word for it: ask a consensus node for the payment's record and check it.
  const confirmPaid = async (p) => {
    if (!p?.ok || !p.plan || !p.result?.txId) return null;
    try {
      const rec = await client.paymentRecord(p.result.txId);
      const c = checkPayment(rec, p.plan);
      if (c.ok) {
        out(`  ✓ confirmed by consensus node ${rec.node ?? "(any)"}: ${formatHbar(BigInt(p.plan.tinybars))} from ${p.plan.source} to ${p.plan.destination}`);
        return { by: rec.node ?? "consensus node", at: rec.consensusTimestamp };
      }
      out(`  ✗ the network does not confirm it: ${c.problems.join("; ")}`);
      return { by: rec.node ?? "consensus node", problems: c.problems.slice(0, 3) };
    } catch (e) {
      out(`  … could not ask a consensus node for the record: ${preview(e?.message ?? String(e), 160)}`);
      return null;
    }
  };

  const results = [];
  try {
    const t = Math.floor(now() / 1000);
    const task = {
      id: `t${t}`,
      kind: config.task.kind,
      account: config.task.account,
      timestamp: consensusTimestamp(now() - 30_000),
      reward: reward.toString(),
      workers: team.map((w) => w.name),
      ...(code ? { code } : {}),
    };
    out(`Task ${task.id}: balances of ${task.account} at ${task.timestamp} · reward ${formatHbar(reward)}`);
    await post(client, config.board, { type: "task", ...task }, out);

    for (const w of team) {
      const key = readSecret(API_KEY[w.provider] ?? "", env);
      const r = { worker: w, answer: null, error: null, model: w.model, usage: null, ms: 0 };
      results.push(r);
      if (!key) {
        r.skipped = true;
        r.error = `no ${w.provider} key`;
        out(`\n${w.name}: skipped (${r.error})`);
        continue;
      }
      out(`\n${w.name} (${w.provider} ${w.model}) working…`);
      const started = now();
      try {
        const done = await runWorkerImpl(w.provider, {
          key,
          model: w.model,
          system: SYSTEM_PROMPT,
          prompt: taskPrompt(task),
          tool: mirrorTool(config.mirror, fetchImpl),
          fetchImpl,
        });
        r.model = done.model;
        r.usage = done.usage;
        r.answer = extractJson(done.text);
        if (!r.answer) r.error = "no JSON in the answer";
      } catch (e) {
        r.error = preview(e?.message ?? String(e), 200);
      }
      r.ms = now() - started;
      out(`  ${r.error ? `✗ ${r.error}` : "answered"} in ${(r.ms / 1000).toFixed(1)} s${r.usage ? ` · ${r.usage.toolCalls} tool calls · ${r.usage.input + r.usage.output} tokens` : ""}`);
      r.result = await post(
        client,
        config.board,
        {
          type: "result",
          task: task.id,
          agent: w.name,
          model: r.model,
          answer: r.answer ? compactAnswer(r.answer) : { error: r.error },
          ms: r.ms,
          tokens: r.usage ? r.usage.input + r.usage.output : null,
          tools: r.usage?.toolCalls ?? null,
        },
        out,
      );
    }

    out("\nVerifier: reading the truth from the mirror node…");
    const truth = await truthAt(config.mirror, task.account, task.timestamp, fetchImpl);
    out(`  ${task.account}: ${truth.tokens.size} token balance(s) + HBAR`);
    for (const r of results) {
      if (r.skipped) continue;
      r.measured = score(truth, r.answer);
      r.passed = r.measured.score >= config.task.passScore;
      out(`  ${r.worker.name}: ${r.measured.right}/${r.measured.items} right → score ${r.measured.score}${r.passed ? " ✓ earned" : " ✗ not earned"}`);
      for (const w of r.measured.wrong.slice(0, 3)) out(`    - ${w}`);
      const sent = await post(
        client,
        config.board,
        { type: "score", task: task.id, agent: r.worker.name, score: r.measured.score, right: r.measured.right, items: r.measured.items, passed: r.passed },
        out,
      );
      r.scoreSequence = sent.sequence;
      r.scoreText = sent.text;
    }

    // ERC-8004: the measured score as on-chain feedback, pointing to the score message on the board
    let reputationContract = null;
    for (const r of results) {
      if (!r.measured || r.worker.agentId === null || r.worker.agentId === undefined) continue;
      try {
        reputationContract ??= await contractIdOf(config.mirror, REPUTATION_REGISTRY, fetchImpl);
        const fb = await giveFeedback({
          sdk: client.sdk,
          client: client.raw,
          contractId: reputationContract,
          agentId: r.worker.agentId,
          score: r.measured.score,
          feedbackURI: `${config.mirror}/api/v1/topics/${config.board}/messages/${r.scoreSequence}`,
        });
        r.feedback = fb.txId;
        out(`  ERC-8004 feedback for ${r.worker.name} (agent ${r.worker.agentId}): ${(fb.value / 100).toFixed(2)}`);
        await post(
          client,
          config.board,
          { type: "feedback", task: task.id, agent: r.worker.name, agentId: String(r.worker.agentId), value: fb.value, decimals: 2, txId: fb.txId },
          out,
        );
      } catch (e) {
        out(`  ✗ ERC-8004 feedback for ${r.worker.name}: ${preview(e?.message ?? String(e), 200)}`);
      }
    }

    // ERC-8004 validation: each worker asks the verifier, on-chain and from its own account, to validate its answer;
    // the verifier answers with the measured score. Both point to the board messages they are about.
    let validationContract = null;
    let validator = null;
    const messageURI = (seq) => `${config.mirror}/api/v1/topics/${config.board}/messages/${seq}`;
    for (const r of results) {
      const w = r.worker;
      if (!r.measured || w.agentId === null || w.agentId === undefined || !w.keyFile || !w.payout || !r.result?.sequence || !r.scoreSequence) continue;
      try {
        validationContract ??= await contractIdOf(config.mirror, VALIDATION_REGISTRY, fetchImpl);
        validator ??= await evmAddressOfAccount(config.mirror, config.operator, fetchImpl);
        const requestHash = sha256Bytes(r.result.text);
        const req = await requestValidationImpl({
          sdk: client.sdk,
          contractId: validationContract,
          accountId: w.payout,
          keyDer: readKey(w.keyFile),
          validator,
          agentId: w.agentId,
          requestURI: messageURI(r.result.sequence),
          requestHash,
        });
        const res = await respondValidation({
          sdk: client.sdk,
          client: client.raw,
          contractId: validationContract,
          requestHash,
          score: r.measured.score,
          responseURI: messageURI(r.scoreSequence),
          responseHash: sha256Bytes(r.scoreText),
        });
        out(`  ERC-8004 validation for ${w.name}: requested by its own account, answered ${res.response}/100 by the verifier`);
        await post(
          client,
          config.board,
          { type: "validation", task: task.id, agent: w.name, agentId: String(w.agentId), response: res.response, requestHash: toHex(requestHash), requestTx: req.txId, txId: res.txId },
          out,
        );
      } catch (e) {
        out(`  ✗ ERC-8004 validation for ${w.name}: ${preview(e?.message ?? String(e), 200)}`);
      }
    }

    if (noPay) {
      out("\n--no-pay: nothing paid.");
    } else {
      const limits = autopayLimits(config);
      const day = utcDay(now());
      let paidThisRound = 0n;
      for (const r of results.filter((x) => x.passed)) {
        out(`\nPaying ${r.worker.name} for ${task.id}`);
        if (!r.worker.payout) {
          out("  ✗ no payout account (team.mjs accounts)");
          continue;
        }
        if (auto && paidThisRound + reward > limits.perRound) {
          out(`  ✗ skipped: over the autopay limit of ${formatHbar(limits.perRound)} per round`);
          continue;
        }
        if (auto && spentToday(home, day) + reward > limits.perDay) {
          out(`  ✗ skipped: the autopay limit of ${formatHbar(limits.perDay)} a day is reached`);
          continue;
        }
        try {
          const p = await payGuarded({
            mandate: config.verifier.mandate,
            to: r.worker.payout,
            tinybars: reward,
            confirm,
            out,
            auto: auto ? { maxTinybars: limits.perPayment } : null,
          });
          if (p.ok && auto) {
            paidThisRound += reward;
            recordAutopay(home, day, reward);
          }
          if (p.ok) {
            r.paid = p.result?.txId ?? true;
            const confirmed = await confirmPaid(p);
            await post(
              client,
              config.board,
              {
                type: "payment", task: task.id, agent: r.worker.name, to: r.worker.payout, tinybars: reward.toString(), via: config.verifier.mandate, txId: p.result?.txId ?? null,
                ...(confirmed ? { confirmed } : {}),
                ...(p.reconciled ? { landed: "intent nonce used" } : {}),
              },
              out,
            );
          }
        } catch (e) {
          out(`  ✗ ${preview(e?.message ?? String(e), 300)}`);
        }
      }
    }

    // The agent company. A manager's leash is measured on the board: its past scores and this round's (read once).
    let leash = null;
    const managerCap = async (name, current) => {
      if (leash?.name === name) return leash.cap;
      const { agents } = buildState(await readBoardImpl(config.mirror, config.board, { fetchImpl }), { boardAccount: config.operator });
      const me = agents.find((a) => a.name === name);
      const past = (me?.rounds ?? []).filter((x) => x.task !== task.id).map((x) => x.score);
      const cap = companyCap(typeof current === "number" ? [...past, current] : past);
      leash = { name, cap, company: me?.company ?? [] };
      return cap;
    };
    const dayOf = (at) => (at ? utcDay(Number(String(at).split(".")[0]) * 1000) : null);

    // The manager's budget: what its hires draw through Agent Accounts is an HBAR allowance from the manager's own
    // account. After every round the manager checks it against what it has earned for them (half of its own daily
    // limit): cut at once when over it (its level dropped), refilled when under half of it. It signs the approval
    // with its own key and pays the fee.
    const bud = config.company?.budget;
    if (auto && !noPay && bud?.manager) {
      const mw = team.find((w) => w.name === bud.manager);
      const mr = results.find((r) => r.worker.name === bud.manager);
      out(`\n${bud.manager}'s budget at Agent Accounts`);
      try {
        if (!mw?.keyFile || !mw.payout) throw new Error("no account or key in the box");
        const cap = await managerCap(bud.manager, mr?.measured?.score);
        const left = await hbarAllowance(config.mirror, mw.payout, DIAMOND_ID, fetchImpl);
        const today = utcDay(now());
        const refillsToday = leash.company.filter((c) => c.action === "budget" && c.verdict === "refill" && dayOf(c.at) === today).length;
        const passedNow = !!mr?.passed;
        const plan = budgetPlan({ remaining: left, cap, refillsToday, maxRefills: Number(bud.maxRefillsPerDay ?? 3), passed: bud.expiry ? passedNow : true });
        let budgetAfter = left;
        out(`  ${formatHbar(left)} left for its hires · ${cap.level}: it has earned ${formatHbar(plan.target)} a day for them`);
        if (plan.action === "keep") {
          out(`  kept as it is${plan.why ? ` (${plan.why})` : ""}`);
        } else {
          // the same company rule its agent wallet applies to an allowance asked for from the console
          const guard = decideHederaTx(budgetApproval(mw.payout, plan.target), { accountId: mw.payout, cap });
          if (guard.verdict !== "auto") throw new Error(`its wallet rule refuses it: ${guard.reasons.join("; ")}`);
          const balance = (await accountInfo(config.mirror, mw.payout, fetchImpl)).tinybars;
          const floor = parseHbar(String(bud.minBalanceHbar ?? "2"));
          if (balance < floor) {
            out(`  ✗ ${bud.manager} holds ${formatHbar(balance)}, under ${formatHbar(floor)}: no fee spent on it this round`);
          } else {
            const tx = await approveImpl({ sdk: client.sdk, accountId: mw.payout, keyDer: readKey(mw.keyFile), spender: DIAMOND_ID, tinybars: plan.target });
            budgetAfter = plan.target;
            out(`  ✓ ${plan.action === "cut" ? "cut" : "refilled"} to ${formatHbar(plan.target)}, signed with its own key · ${tx.status} · ${tx.txId}`);
            await post(
              client,
              config.board,
              {
                type: "company", manager: bud.manager, action: "budget", verdict: plan.action, agent: bud.for ?? null, task: task.id,
                tinybars: plan.target.toString(), before: left.toString(), cap: { level: cap.level }, txId: tx.txId,
                ...(tx.status === "SUCCESS" ? { confirmed: { by: "consensus node receipt", status: tx.status } } : {}),
              },
              out,
            );
          }
        }

        // The budget's expiry: a scheduled zero the network runs by itself unless a passed round moves it forward.
        // The board pays for it and holds its admin key; the manager's key signs the approval inside it.
        const ex = bud.expiry;
        if (ex && ex.enabled !== false) {
          try {
            const sched = expiryImpl ?? { create: (a) => client.scheduleAllowanceExpiry(a), remove: (id) => client.deleteSchedule(id) };
            const xp = expiryPlan({
              now: now(), pending: lastExpiry(leash.company), passed: passedNow, budget: budgetAfter,
              hours: Number(ex.hours ?? 6), renewUnderHours: Number(ex.renewUnderHours ?? 3),
            });
            if (xp.action === "keep") {
              out(`  expiry: ${xp.why}`);
            } else {
              const expiresSec = Math.floor(xp.expiresAt / 1000);
              const s = await sched.create({ owner: mw.payout, ownerKeyDer: readKey(mw.keyFile), spender: DIAMOND_ID, expiresAt: expiresSec * 1000, memo: `H10X: ${bud.manager}'s budget for ${bud.for ?? "its hires"} closes unless re-earned` });
              const at = new Date(expiresSec * 1000).toISOString().slice(0, 16).replace("T", " ");
              out(`  ✓ ${xp.action === "renew" ? "re-earned: it now closes" : "it closes on its own"} at ${at} UTC unless re-earned · schedule ${s.scheduleId} · ${s.status}`);
              if (s.signed && (!s.signed.manager || s.signed.error)) out(`  ✗ the schedule may lack ${bud.manager}'s signature: ${preview(s.signed.error ?? "not on it", 120)}`);
              let deleted = null;
              if (xp.replaces) {
                try {
                  deleted = (await sched.remove(xp.replaces)).status;
                  out(`  old expiry ${xp.replaces} deleted (${deleted})`);
                } catch (e) {
                  out(`  ✗ old expiry ${xp.replaces} not deleted (${preview(e?.message ?? String(e), 120)}): it closes the budget earlier, the safe side`);
                }
              }
              await post(
                client,
                config.board,
                {
                  type: "company", manager: bud.manager, action: "expiry", verdict: xp.action, agent: bud.for ?? null, task: task.id,
                  scheduleId: s.scheduleId, expiresAt: String(expiresSec), hours: Number(ex.hours ?? 6), txId: s.txId,
                  ...(xp.replaces ? { replaces: xp.replaces, deleted } : {}),
                  ...(s.status === "SUCCESS" ? { confirmed: { by: "consensus node receipt", status: s.status } } : {}),
                },
                out,
              );
            }
          } catch (e) {
            out(`  ✗ expiry: ${preview(e?.message ?? String(e), 200)}`);
          }
        }
      } catch (e) {
        out(`  ✗ ${preview(e?.message ?? String(e), 200)}`);
      }
    }

    // The manager shares part of its reward with the worker whose answer confirmed its own, paid by the manager's
    // hire (its sub-mandate), from what the manager earned
    const so = config.company?.secondOpinion;
    if (!noPay && so) {
      const mgr = results.find((r) => r.worker.name === so.manager);
      const peer = results.find((r) => r.worker.name === so.to);
      const same = (a, b) => JSON.stringify(compactAnswer(a)) === JSON.stringify(compactAnswer(b));
      if (mgr?.paid && peer?.passed && peer.worker.payout && same(mgr.answer, peer.answer)) {
        const fee = (reward * BigInt(Math.round(Number(so.share) * 100))) / 100n;
        out(`\n${so.manager} pays ${so.to} ${formatHbar(fee)} for confirming its answer, through ${so.via}`);
        // The loop closes both ways: a hire's mandate is used only while it fits in what its manager may hand out *now*.
        // A mandate signed during a good run is not used after the manager's leash shrinks below it.
        let ceiling = null;
        try {
          const cap = await managerCap(so.manager, mgr.measured.score);
          ceiling = { maxPerTx: cap.maxPerTx, dailyCap: cap.dailyCap };
          out(`  ${so.manager} is ${cap.level}: it may hand out up to ${formatHbar(cap.maxPerTx)} per payment and ${formatHbar(cap.dailyCap)} a day`);
        } catch (e) {
          out(`  ✗ could not read ${so.manager}'s leash from the board (${preview(e?.message ?? String(e), 120)}): not paying through ${so.via} this round`);
        }
        try {
          const p = ceiling ? await payGuarded({ mandate: so.via, to: peer.worker.payout, tinybars: fee, confirm, out, auto: auto ? { maxTinybars: fee } : null, ceiling }) : { ok: false };
          if (p.paused) {
            await post(
              client,
              config.board,
              { type: "company", manager: so.manager, action: "paused", agent: so.via, task: task.id, mandate: p.paused, cap: { maxPerTx: ceiling.maxPerTx.toString(), dailyCap: ceiling.dailyCap.toString() } },
              out,
            );
          }
          if (p.ok) {
            const confirmed = await confirmPaid(p);
            await post(
              client,
              config.board,
              {
                type: "company", manager: so.manager, action: "second-opinion", agent: so.via, to: so.to, task: task.id, tinybars: fee.toString(), txId: p.result?.txId ?? null,
                ...(confirmed ? { confirmed } : {}),
                ...(p.reconciled ? { landed: "intent nonce used" } : {}),
              },
              out,
            );
          }
        } catch (e) {
          out(`  ✗ ${preview(e?.message ?? String(e), 300)}`);
        }
      }
    }

    await dropShared();

    out(`\nRound ${task.id} done:`);
    for (const r of results) {
      const s = r.measured ? `score ${r.measured.score}` : r.error;
      out(`  ${r.worker.name.padEnd(14)} ${s}${r.paid ? ` · paid ${formatHbar(reward)}` : ""}`);
    }
    out(`  https://hashscan.io/testnet/topic/${config.board}`);
    return { task, results };
  } finally {
    await dropShared();
    client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const args = process.argv.slice(2);
    if (args.length > 1 || args.some((a) => a !== "--no-pay" && a !== "--auto")) throw new Error("Usage: round.mjs [--auto | --no-pay]");
    const noPay = args.includes("--no-pay");
    const auto = args.includes("--auto");
    if (!noPay && !auto && !process.stdin.isTTY) throw new Error("round.mjs needs a terminal to confirm payments (or --auto / --no-pay)");
    const rl = noPay || auto ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      await round({ noPay, auto, confirm: rl ? (q) => rl.question(q) : undefined });
    } finally {
      rl?.close();
    }
  })().catch((e) => {
    console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
    process.exitCode = 1;
  });
}
