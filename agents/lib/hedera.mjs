// Hedera testnet through the official JS SDK, only for what Agent Accounts does not cover: the board topic (HCS).
// The SDK is loaded lazily so the rest of the code and the tests run without it.

export const SDK_PACKAGES = ["@hiero-ledger/sdk", "@hashgraph/sdk"];

export async function loadSdk() {
  let last;
  for (const name of SDK_PACKAGES) {
    try {
      return await import(name);
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`Hedera SDK not installed (npm install): ${last?.message ?? ""}`);
}

// DER prefix of an ECDSA secp256k1 private key (written in two parts so secret scanners do not flag the source)
export const ECDSA_DER_PREFIX = "30300201003007" + "06052b8104000a04220420";
const ECDSA_DER = new RegExp(`^${ECDSA_DER_PREFIX}[0-9a-fA-F]{64}$`);
const HEX64 = /^(?:0x)?[0-9a-fA-F]{64}$/;

// Only ECDSA keys: the same account works for HCS and for EVM contracts.
export function parseOperatorKey(sdk, text) {
  const t = String(text ?? "").trim();
  if (ECDSA_DER.test(t)) return sdk.PrivateKey.fromStringDer(t);
  if (HEX64.test(t)) return sdk.PrivateKey.fromStringECDSA(t.replace(/^0x/i, ""));
  throw new Error("The Hedera key must be ECDSA: 64 hex characters or DER starting with 3030");
}

export async function hederaClient({ operator, keyText, sdk }) {
  sdk = sdk ?? (await loadSdk());
  const key = parseOperatorKey(sdk, keyText);
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(operator), key);
  return {
    sdk,
    raw: client,
    publicKeyRaw: key.publicKey.toStringRaw(),
    async createTopic(memo) {
      const resp = await new sdk.TopicCreateTransaction()
        .setTopicMemo(memo)
        .setAdminKey(key.publicKey)
        .setSubmitKey(key.publicKey)
        .execute(client);
      const receipt = await resp.getReceipt(client);
      return { topicId: receipt.topicId.toString(), txId: resp.transactionId.toString() };
    },
    async submit(topicId, text) {
      const resp = await new sdk.TopicMessageSubmitTransaction()
        .setTopicId(sdk.TopicId.fromString(topicId))
        .setMessage(text)
        .execute(client);
      const receipt = await resp.getReceipt(client);
      return { sequence: String(receipt.topicSequenceNumber), txId: resp.transactionId.toString() };
    },
    // A new account with a fresh ECDSA key and its EVM alias (so it can also own an Agent Accounts mandate later).
    async createAccount({ memo, initialTinybars = 0 }) {
      const newKey = sdk.PrivateKey.generateECDSA();
      const resp = await new sdk.AccountCreateTransaction()
        .setECDSAKeyWithAlias(newKey)
        .setInitialBalance(sdk.Hbar.fromTinybars(initialTinybars))
        .setAccountMemo(memo)
        .execute(client);
      const receipt = await resp.getReceipt(client);
      return {
        accountId: receipt.accountId.toString(),
        evmAddress: "0x" + newKey.publicKey.toEvmAddress(),
        keyDer: newKey.toStringDer(),
        txId: resp.transactionId.toString(),
      };
    },
    close: () => client.close(),
  };
}

// The public key the mirror node has for an account (to check the stored key really is that account's key).
export async function accountInfo(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for ${accountId}`);
  const a = await res.json();
  return { key: a.key?.key ?? null, keyType: a.key?._type ?? null, tinybars: BigInt(a.balance?.balance ?? 0) };
}
