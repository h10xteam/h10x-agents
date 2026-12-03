import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_FILE = path.join(here, "..", "config", "testnet.json");

export function loadConfig(file = CONFIG_FILE) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  if (c.network !== "testnet") throw new Error("H10X Agents runs on Hedera testnet only");
  if (!/^0\.0\.\d+$/.test(c.operator ?? "")) throw new Error("config: operator must be a Hedera account id");
  return c;
}
