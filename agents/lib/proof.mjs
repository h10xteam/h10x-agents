// Proof, not promises: what the verifier checks for itself instead of taking someone's word for it.
//   - checkPayment: the relayer says "Payment executed on-chain"; a consensus node's record of that transaction must
//     show the same thing (status, who paid, who received, how much) before the board calls it confirmed.
//   - codeVersion: the commit of the code that scored a round, so anyone can run the same check again.

import fs from "node:fs";
import path from "node:path";

// record: { status, transfers: [{ account, tinybars (bigint), approved }] } from a consensus node (parent + children)
// plan:   { source, destination, tinybars } of the payment that was signed
export function checkPayment(record, plan) {
  const problems = [];
  const amount = BigInt(plan.tinybars);
  if (!record) return { ok: false, problems: ["no record"] };
  if (record.status !== "SUCCESS") problems.push(`status ${record.status ?? "unknown"}`);
  const transfers = record.transfers ?? [];
  const credit = transfers.some((t) => t.account === plan.destination && BigInt(t.tinybars) === amount);
  const debit = transfers.some((t) => t.account === plan.source && BigInt(t.tinybars) === -amount);
  if (!credit) problems.push(`no credit of ${amount} tinybars to ${plan.destination}`);
  if (!debit) problems.push(`no debit of ${amount} tinybars from ${plan.source}`);
  return { ok: problems.length === 0, problems };
}

// The commit checked out in a git working tree (null when it cannot be read: no .git, or not readable).
export function codeVersion(root) {
  try {
    const git = path.join(root, ".git");
    const head = fs.readFileSync(path.join(git, "HEAD"), "utf8").trim();
    const sha = (s) => (/^[0-9a-f]{40}$/.test(s) ? s : null);
    if (!head.startsWith("ref: ")) return sha(head);
    const ref = head.slice(5).trim();
    if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.includes("..")) return null;
    const loose = path.join(git, ref);
    if (fs.existsSync(loose)) return sha(fs.readFileSync(loose, "utf8").trim());
    const packed = fs.readFileSync(path.join(git, "packed-refs"), "utf8").split("\n");
    const line = packed.find((l) => l.endsWith(` ${ref}`));
    return line ? sha(line.split(" ")[0]) : null;
  } catch {
    return null;
  }
}
