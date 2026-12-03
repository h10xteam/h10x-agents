// Limits for paying without asking, on top of the limits the owner signed in Agent Accounts. A small ledger in the
// box (~/.h10x/autopay.json) keeps what was paid automatically today (UTC).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseHbar } from "./agent-accounts.mjs";

export const ledgerFile = (home = os.homedir()) => path.join(home, ".h10x", "autopay.json");
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

export function autopayLimits(config) {
  const a = config.autopay ?? {};
  return {
    perPayment: parseHbar(a.maxPerPaymentHbar ?? "0.2"),
    perRound: parseHbar(a.maxPerRoundHbar ?? "0.5"),
    perDay: parseHbar(a.maxPerDayHbar ?? "5"),
  };
}

export function spentToday(home, day) {
  try {
    const l = JSON.parse(fs.readFileSync(ledgerFile(home), "utf8"));
    return l.day === day ? BigInt(l.spent) : 0n;
  } catch {
    return 0n;
  }
}

export function recordAutopay(home, day, tinybars) {
  const file = ledgerFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const spent = spentToday(home, day) + BigInt(tinybars);
  fs.writeFileSync(file, JSON.stringify({ day, spent: spent.toString() }) + "\n", { mode: 0o600 });
  return spent;
}
