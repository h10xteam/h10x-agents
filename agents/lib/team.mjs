// Who works: the workers from the config, with the payout account each one got from «team.mjs accounts».
// Payout ids live in the config once published; until then, in ~/.h10x/team.json inside the box.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const teamFile = (home = os.homedir()) => path.join(home, ".h10x", "team.json");

export function readTeamFile(home) {
  try {
    return JSON.parse(fs.readFileSync(teamFile(home), "utf8"));
  } catch {
    return { workers: {} };
  }
}

export function loadTeam(config, home) {
  const local = readTeamFile(home).workers ?? {};
  return (config.workers ?? []).map((w) => ({
    ...w,
    payout: w.payout ?? local[w.name]?.accountId ?? null,
    evmAddress: w.evmAddress ?? local[w.name]?.evmAddress ?? null,
    agentId: w.agentId ?? local[w.name]?.agentId ?? null,
    keyFile: local[w.name]?.keyFile ?? null,
  }));
}

export function saveWorkerFields(home, name, fields) {
  const team = readTeamFile(home);
  team.workers = { ...(team.workers ?? {}), [name]: { ...(team.workers?.[name] ?? {}), ...fields } };
  fs.mkdirSync(path.dirname(teamFile(home)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(teamFile(home), JSON.stringify(team, null, 2) + "\n", { mode: 0o600 });
}

export function saveWorkerAccount(home, name, { accountId, evmAddress, keyDer, txId }) {
  const dir = path.join(home ?? os.homedir(), ".h10x");
  const keys = path.join(dir, "keys");
  fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
  const keyFile = path.join(keys, `${name}.der`);
  fs.writeFileSync(keyFile, keyDer + "\n", { mode: 0o600 });
  const team = readTeamFile(home);
  team.workers = { ...(team.workers ?? {}), [name]: { accountId, evmAddress, keyFile, txId } };
  fs.writeFileSync(teamFile(home), JSON.stringify(team, null, 2) + "\n", { mode: 0o600 });
}
