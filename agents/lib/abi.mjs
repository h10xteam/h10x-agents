// Minimal ABI encoding and decoding for the few contract calls the desk makes. No dependencies, so the tests run
// without node_modules.

export const strip = (h) => String(h ?? "").replace(/^0x/i, "");
export const word = (hex) => strip(hex).padStart(64, "0");
export const uint = (n) => word(BigInt(n).toString(16));
export const addr = (evm) => word(strip(evm).toLowerCase());

// Long-zero EVM address of a Hedera entity (0.0.X) and back.
export function evmOf(id) {
  const m = /^0\.0\.(\d+)$/.exec(String(id ?? ""));
  if (!m) throw new Error(`Not a Hedera id: ${id}`);
  return "0x" + BigInt(m[1]).toString(16).padStart(40, "0");
}
export function idOfEvm(evm) {
  const h = strip(evm).toLowerCase();
  return /^0{24}[0-9a-f]{16}$/.test(h) ? `0.0.${BigInt("0x" + h)}` : null;
}
export const sameAddress = (a, b) => strip(a).toLowerCase().padStart(40, "0") === strip(b).toLowerCase().padStart(40, "0");

export function words(hex) {
  const h = strip(hex);
  const out = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(h.slice(i, i + 64));
  return out;
}
export const big = (w) => BigInt("0x" + (w || "0"));
export const addressOf = (w) => "0x" + String(w).slice(24).toLowerCase();
export function int24(w) {
  let v = big(w) & 0xffffffn;
  if (v >= 0x800000n) v -= 0x1000000n;
  return Number(v);
}

// A dynamic array (uint or address) that starts at a byte offset of the return data.
export function arrayAt(hex, byteOffset, kind = "uint") {
  const h = strip(hex);
  const start = Number(byteOffset) * 2;
  const len = Number(big(h.slice(start, start + 64)));
  const items = [];
  for (let i = 0; i < len; i++) {
    const w = h.slice(start + 64 + i * 64, start + 128 + i * 64);
    items.push(kind === "address" ? addressOf(w) : big(w));
  }
  return items;
}

export const addressArray = (list) => uint(list.length) + list.map(addr).join("");
export function bytesData(hexData) {
  const h = strip(hexData);
  return uint(h.length / 2) + h + "0".repeat((64 - (h.length % 64)) % 64);
}

// SaucerSwap V2 path: token (20 bytes) · fee (3 bytes) · token (20 bytes)
export const v2Path = (tokenIn, fee, tokenOut) => strip(tokenIn).toLowerCase().padStart(40, "0") + Number(fee).toString(16).padStart(6, "0") + strip(tokenOut).toLowerCase().padStart(40, "0");
