// Secrets reach a program only as systemd credentials («hagente correr»): files in $CREDENTIALS_DIRECTORY that
// exist while the process runs. Nothing here prints them.

import fs from "node:fs";
import path from "node:path";

export const SECRET_NAMES = { hedera: "hedera-key", anthropic: "anthropic-key", gemini: "gemini-key" };

export function readSecret(name, env = process.env) {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir || !/^[a-z-]+$/.test(name)) return null;
  try {
    return fs.readFileSync(path.join(dir, name), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function needSecret(name, env = process.env) {
  const v = readSecret(name, env);
  if (!v) throw new Error(`Missing ${name}: run this with "hagente correr" after "hagente clave"`);
  return v;
}
