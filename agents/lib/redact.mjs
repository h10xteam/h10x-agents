// Last line of defence before anything is printed or saved: hides fields whose name looks secret and any
// 64-hex-digit value (the size of a private key). Public keys (66 or 130 hex digits), addresses (40) and
// signatures (130) are kept.

const SECRET_FIELD = /priv|secret|seed|mnemonic|password|passphrase|cipher|encrypt/i;
const HEX64 = /\b(?:0x)?[0-9a-fA-F]{64}\b/g;

export function redact(value) {
  if (typeof value === "string") return value.replace(HEX64, "[hidden]");
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_FIELD.test(k) ? "[hidden]" : redact(v)]),
    );
  }
  return value;
}

export function preview(value, max = 2_000) {
  const text = typeof value === "string" ? redact(value) : JSON.stringify(redact(value));
  return text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters)` : text;
}
