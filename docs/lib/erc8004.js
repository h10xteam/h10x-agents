// Read-only ERC-8004 reputation from the browser: getSummary() on the official Reputation Registry (Hedera testnet)
// through the mirror node's contracts/call. Minimal ABI encoding, no dependencies.

export const IDENTITY_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
export const REPUTATION_REGISTRY = "0x8004B663056A597Dffe9eCcC1965A193B7388713";
const GET_SUMMARY = "81bbba58"; // getSummary(uint256,address[],string,string)

const word = (h) => h.padStart(64, "0");
const utf8Hex = (s) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

function encString(s) {
  const h = utf8Hex(s);
  const padded = h.length % 64 ? h + "0".repeat(64 - (h.length % 64)) : h;
  return word((h.length / 2).toString(16)) + padded;
}

export function encodeGetSummary(agentId, clients, tag1 = "", tag2 = "") {
  const arr = word(clients.length.toString(16)) + clients.map((a) => word(a.replace(/^0x/, "").toLowerCase())).join("");
  const t1 = encString(tag1);
  const t2 = encString(tag2);
  const offArr = 4 * 32;
  const offT1 = offArr + arr.length / 2;
  const offT2 = offT1 + t1.length / 2;
  return (
    "0x" +
    GET_SUMMARY +
    word(BigInt(agentId).toString(16)) +
    word(offArr.toString(16)) +
    word(offT1.toString(16)) +
    word(offT2.toString(16)) +
    arr +
    t1 +
    t2
  );
}

export function decodeSummary(result) {
  const h = String(result ?? "").replace(/^0x/, "");
  if (h.length < 192) return null;
  const w = (i) => BigInt("0x" + h.slice(i * 64, i * 64 + 64));
  let value = w(1);
  if (value >= 1n << 255n) value -= 1n << 256n;
  const decimals = Number(w(2));
  return { count: Number(w(0)), value: Number(value) / 10 ** decimals, decimals };
}

export async function evmAddressOf(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}`);
  if (!res.ok) throw new Error(`Mirror node HTTP ${res.status}`);
  return (await res.json()).evm_address;
}

export async function onChainSummary(mirror, agentId, client, tag1 = "accuracy", fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/contracts/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: REPUTATION_REGISTRY, data: encodeGetSummary(agentId, [client], tag1, ""), block: "latest", estimate: false }),
  });
  if (!res.ok) throw new Error(`contracts/call HTTP ${res.status}`);
  return decodeSummary((await res.json()).result);
}
