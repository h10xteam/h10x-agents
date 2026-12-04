#!/usr/bin/env node
// One HBAR payment from an Agent Accounts mandate, made by a program (no Claude Code). Testnet only.
// It checks the mandate (allowlist, per-payment limit, what can still be spent today), asks the server to build
// the intent, checks every field of it, shows the plan and waits until you type "pay". Only then the agent signs.
//
//   node agents/tools/pay.mjs --mandate Burnbytes-W --to 0.0.11542623 --hbar 0.1

import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  HBAR,
  INTENT_FIELDS,
  PAYMENT_ROUTER,
  addressesIn,
  allowlisted,
  checkIntent,
  compressKey,
  findTypedData,
  formatHbar,
  longZero,
  mandateFor,
  openAgentAccounts,
  parseHbar,
} from "../lib/agent-accounts.mjs";
import { preview } from "../lib/redact.mjs";

const lower = (v) => String(v ?? "").toLowerCase();
const KEEP_PUBLIC = { keep: /hash|transaction|tx/i };

export function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!["--mandate", "--to", "--hbar", "--tinybars"].includes(k) || v === undefined) {
      throw new Error(`Usage: pay.mjs --mandate NAME --to 0.0.X (--hbar 0.1 | --tinybars N)`);
    }
    a[k.slice(2)] = v;
  }
  if (!a.mandate || !a.to || (a.hbar === undefined) === (a.tinybars === undefined)) {
    throw new Error(`Usage: pay.mjs --mandate NAME --to 0.0.X (--hbar 0.1 | --tinybars N)`);
  }
  const tinybars = a.hbar !== undefined ? parseHbar(a.hbar) : BigInt(a.tinybars);
  return { mandate: a.mandate, to: a.to, tinybars };
}

export async function pay({
  mandate: wanted,
  to,
  tinybars,
  confirm,
  out = console.log,
  open = openAgentAccounts,
  openOptions = {},
  now = () => Math.floor(Date.now() / 1000),
  auto = null, // { maxTinybars }: pay without asking, only up to that amount (on top of every mandate check)
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  reconcileDelayMs = 8_000,
  ceiling = null, // { maxPerTx, dailyCap }: refuse a mandate whose own limits are above these (a manager's current leash)
  keyHint = null, // the agent key this mandate used last time: then Agent Accounts is asked about that one key only
}) {
  if (tinybars <= 0n) throw new Error("The amount must be above zero");
  if (auto && tinybars > BigInt(auto.maxTinybars)) throw new Error(`Over the autopay limit of ${formatHbar(auto.maxTinybars)} per payment`);
  if (!auto && typeof confirm !== "function") throw new Error("Paying needs a confirmation (or autopay)");
  // `signed` travels on any error: false means nothing was signed, so a caller may safely try again
  let signed = false;
  let aa;
  let plan = null; // what is about to be signed: kept to reconcile if the reply is lost
  try {
    aa = await open(openOptions);
    const keys = await aa.agentKeys();
    if (!keys.length) throw new Error("The local signer holds no agent keys");
    // Asking about every key at once is what hung on testnet right after a payment; one key answered at once.
    // The hint only narrows the question: the mandate, its key and every limit are still checked below.
    let m = null;
    if (keyHint && keys.some((k) => lower(k.did) === lower(keyHint))) {
      const one = await aa.contexts([keyHint]);
      try {
        m = mandateFor(one, wanted);
      } catch {
        m = null; // the key no longer has that mandate: ask about every key
      }
    }
    m ??= mandateFor(await aa.contexts(keys.map((k) => k.did)), wanted);
    const did = compressKey(m.agentPubKey);
    if (!keys.some((k) => lower(k.did) === did)) throw new Error(`This signer does not hold the key of ${m.nickname}`);

    const dest = allowlisted(m, to);
    const limit = (m.assets ?? []).find((a) => lower(a.asset) === HBAR);
    if (!limit) throw new Error(`${m.nickname} has no HBAR limit`);
    if (ceiling && (BigInt(limit.maxPerTx) > BigInt(ceiling.maxPerTx) || BigInt(limit.dailyCap) > BigInt(ceiling.dailyCap))) {
      out(
        `✗ ${m.nickname} may spend ${formatHbar(limit.maxPerTx)} per payment and ${formatHbar(limit.dailyCap)} a day: above the ` +
          `${formatHbar(ceiling.maxPerTx)} and ${formatHbar(ceiling.dailyCap)} its manager may hand out now. Not used until it is ` +
          `re-signed within that. Nothing signed.`,
      );
      return { ok: false, paused: { maxPerTx: String(limit.maxPerTx), dailyCap: String(limit.dailyCap) } };
    }
    const spend = (m.state?.assetSpend ?? []).find((a) => lower(a.asset) === HBAR);
    if (tinybars > BigInt(limit.maxPerTx)) throw new Error(`Over the per-payment limit of ${formatHbar(limit.maxPerTx)}`);
    if (spend && tinybars > BigInt(spend.spendable)) throw new Error(`Over what ${m.nickname} can still spend today: ${formatHbar(spend.spendable)}`);

    const intentNonce = (BigInt(m.state?.intentNonce ?? 0) + 1n).toString();
    const sources = new Set([longZero(m.sourceAccountId)]);
    try {
      for (const a of addressesIn(await aa.resolveAddresses([m.sourceAccountId]))) sources.add(a);
    } catch {
      // the long-zero address is enough to check the source
    }

    const built = await aa.buildIntent({
      agent_mandate_id: m.agentMandateId,
      destination: dest.evmAddress,
      asset: HBAR,
      value: tinybars.toString(),
      intent_nonce: intentNonce,
    });
    const typed = findTypedData(built);
    if (!typed) {
      out(`✗ build_intent returned no EIP-712 data. Nothing signed.\n  ${preview(built, 1_500)}`);
      return { ok: false };
    }
    const problems = checkIntent(
      typed,
      { mandateId: m.agentMandateId, asset: HBAR, sources: [...sources], destination: dest.evmAddress, value: tinybars, intentNonce },
      now(),
    );
    if (problems.length) {
      out("✗ The intent built by the server does not match the request. Nothing signed.");
      for (const p of problems) out(`  - ${p}`);
      return { ok: false, problems };
    }

    const msg = typed.message;
    out("Payment plan (Hedera testnet)");
    out(`  mandate      ${m.nickname} (${m.agentMandateId})`);
    out(`  from         ${m.sourceAccountId}`);
    out(`  to           ${dest.accountId} (${dest.evmAddress})`);
    out(`  amount       ${formatHbar(tinybars)}`);
    out(`  intent nonce ${intentNonce}`);
    out(`  valid until  ${new Date(Number(msg.validBefore) * 1000).toISOString()}`);
    out(`  contract     ${PAYMENT_ROUTER} (chain 296)`);
    if (spend) out(`  today        ${formatHbar(spend.dailySpent)} spent, ${formatHbar(spend.spendable)} still spendable`);
    if (auto) {
      out(`  approval     automatic: every check passed and it is within ${formatHbar(auto.maxTinybars)}`);
    } else {
      const answer = await confirm('Type "pay" to sign and send: ');
      if (lower(answer).trim() !== "pay") {
        out("Cancelled. Nothing signed.");
        return { ok: false, cancelled: true };
      }
    }

    const intent = Object.fromEntries(INTENT_FIELDS.map((f) => [f, msg[f]]));
    plan = { mandate: m.nickname, mandateId: m.agentMandateId, did, source: m.sourceAccountId, destination: dest.accountId, tinybars: tinybars.toString(), intentNonce };
    signed = true;
    const signature = await aa.sign(did, typed);
    const result = await aa.execute(intent, signature);
    out(`✓ Sent: ${preview(result, 1_500, KEEP_PUBLIC)}`);

    const after = (await aa.contexts([did])).find((c) => c.agentMandateId === m.agentMandateId);
    const s = (after?.state?.assetSpend ?? []).find((a) => lower(a.asset) === HBAR);
    if (s) out(`  today        ${formatHbar(s.dailySpent)} spent, ${formatHbar(s.spendable)} still spendable · intent nonce ${after.state.intentNonce}`);
    return { ok: true, result, plan };
  } catch (e) {
    // Signed, but the reply was lost: before anyone thinks of trying again, ask Agent Accounts whether this intent's
    // nonce has been used. If it has, the payment landed: report it as paid, never pay it twice.
    if (signed && plan && aa) {
      for (const wait of [0, reconcileDelayMs]) {
        if (wait) await sleep(wait);
        try {
          const now = (await aa.contexts([plan.did])).find((c) => c.agentMandateId === plan.mandateId);
          if (now && BigInt(now.state?.intentNonce ?? 0) >= BigInt(plan.intentNonce)) {
            out(`  ✓ the reply was lost (${preview(e?.message ?? String(e), 80)}), but intent nonce ${plan.intentNonce} is used: the payment landed`);
            return { ok: true, result: { txId: null }, plan, reconciled: true };
          }
        } catch {
          // keep the original error
        }
      }
    }
    const err = e instanceof Error ? e : new Error(String(e?.message ?? e));
    try {
      err.signed = signed;
    } catch {
      throw Object.assign(new Error(err.message), { signed });
    }
    throw err;
  } finally {
    await aa?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    if (!process.stdin.isTTY) throw new Error("pay.mjs needs a terminal: it always asks before paying");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const r = await pay({ ...args, confirm: (q) => rl.question(q) });
      process.exitCode = r.ok ? 0 : 1;
    } finally {
      rl.close();
    }
  })().catch((e) => {
    console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
    process.exitCode = 1;
  });
}
