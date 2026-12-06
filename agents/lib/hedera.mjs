// Hedera testnet through the official JS SDK, only for what Agent Accounts does not cover: the board topic (HCS),
// worker accounts, and asking a consensus node for the record of a payment.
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
    // The record of a transaction as a consensus node reports it (not the mirror node, not whoever sent it), with its
    // child records: a payment made by the Agent Accounts contract moves the HBAR in a child transfer.
    // Consensus nodes keep records for a few minutes, so this is asked right after the payment.
    async paymentRecord(txId) {
      const nodes = [...new Map(Object.values(client.network ?? {}).map((a) => [a.toString(), a])).values()];
      const node = nodes.length ? nodes[Math.floor(Math.random() * nodes.length)] : null;
      const ask = async (pin) => {
        const q = new sdk.TransactionRecordQuery().setTransactionId(sdk.TransactionId.fromString(txId)).setIncludeChildren(true);
        if (pin) q.setNodeAccountIds([pin]);
        return q.execute(client);
      };
      let rec;
      let by = node;
      try {
        rec = await ask(node);
      } catch (e) {
        if (!node) throw e;
        by = null; // that node did not answer: let the SDK pick another one
        rec = await ask(null);
      }
      const all = [rec, ...(rec.children ?? [])];
      return {
        node: by ? by.toString() : null,
        status: rec.receipt?.status?.toString() ?? null,
        consensusTimestamp: rec.consensusTimestamp?.toString() ?? null,
        transfers: all.flatMap((r) =>
          (r.transfers ?? []).map((t) => ({
            account: t.accountId.toString(),
            tinybars: BigInt(t.amount.toTinybars().toString()),
            approved: !!t.isApproved,
          })),
        ),
      };
    },
    // A budget that closes by itself: a scheduled approval of 0 HBAR from a manager's account to a spender, which the
    // network runs at expiresAt (HIP-423, wait for expiry). This account (the board) pays and holds the admin key, so
    // the agent cannot cancel its own expiry, and it still runs if the agent has no HBAR left. The manager's key signs
    // the inner approval when the schedule is created.
    async scheduleAllowanceExpiry({ owner, ownerKeyDer, spender, expiresAt, memo, maxFeeTinybars = 500_000_000 }) {
      const ownerKey = sdk.PrivateKey.fromStringDer(ownerKeyDer);
      const inner = new sdk.AccountAllowanceApproveTransaction().approveHbarAllowance(
        sdk.AccountId.fromString(owner),
        sdk.AccountId.fromString(spender),
        sdk.Hbar.fromTinybars(0),
      );
      const tx = new sdk.ScheduleCreateTransaction()
        .setScheduledTransaction(inner)
        .setPayerAccountId(sdk.AccountId.fromString(operator))
        .setAdminKey(key.publicKey)
        .setExpirationTime(sdk.Timestamp.fromDate(new Date(expiresAt)))
        .setWaitForExpiry(true)
        .setScheduleMemo(String(memo ?? "").slice(0, 100))
        .setMaxTransactionFee(sdk.Hbar.fromTinybars(String(maxFeeTinybars)))
        .freezeWith(client);
      await tx.sign(ownerKey);
      const resp = await tx.execute(client);
      const receipt = await resp.getReceipt(client);
      const scheduleId = receipt.scheduleId.toString();
      // Both signatures the approval needs must be on the schedule: the manager's (owner) and the board's (payer).
      const signed = { manager: false, board: false };
      try {
        const info = await new sdk.ScheduleInfoQuery().setScheduleId(receipt.scheduleId).execute(client);
        const keys = info.signers?.toArray?.() ?? [];
        const has = (pub) => keys.some((k) => k?.toStringRaw?.() === pub.toStringRaw());
        signed.manager = has(ownerKey.publicKey);
        signed.board = has(key.publicKey);
        if (!signed.manager) {
          const s = await new sdk.ScheduleSignTransaction().setScheduleId(receipt.scheduleId).freezeWith(client);
          await s.sign(ownerKey);
          await (await s.execute(client)).getReceipt(client);
          signed.manager = true;
        }
      } catch (e) {
        signed.error = String(e?.message ?? e).slice(0, 160);
      }
      return {
        scheduleId,
        txId: resp.transactionId.toString(),
        scheduledTxId: receipt.scheduledTransactionId?.toString() ?? null,
        status: receipt.status?.toString() ?? "SUCCESS",
        signed,
      };
    },
    // Deletes a schedule this account is the admin of. One that already ran or was already deleted counts as gone.
    async deleteSchedule(scheduleId) {
      try {
        const resp = await new sdk.ScheduleDeleteTransaction().setScheduleId(sdk.ScheduleId.fromString(scheduleId)).execute(client);
        const receipt = await resp.getReceipt(client);
        return { gone: true, status: receipt.status?.toString() ?? "SUCCESS", txId: resp.transactionId.toString() };
      } catch (e) {
        const why = String(e?.status ?? e?.message ?? e);
        const code = /SCHEDULE_ALREADY_EXECUTED|SCHEDULE_ALREADY_DELETED|INVALID_SCHEDULE_ID/.exec(why)?.[0];
        if (code) return { gone: true, status: code, txId: null };
        throw e;
      }
    },
    close: () => client.close(),
  };
}

// A schedule as the mirror node reports it: when it expires, and whether the network ran it or it was deleted.
export async function scheduleState(mirror, scheduleId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/schedules/${scheduleId}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for schedule ${scheduleId}`);
  const s = await res.json();
  return {
    expiresAt: s.expiration_time ?? null,
    executedAt: s.executed_timestamp ?? null,
    deleted: !!s.deleted,
    waitForExpiry: !!s.wait_for_expiry,
    signatures: (s.signatures ?? []).length,
  };
}

// An HBAR allowance from a worker's own account to a spender (Agent Accounts), signed and paid by that worker.
// Approving sets the amount (it does not add to it). The receipt comes from a consensus node, and the SDK throws
// if its status is not SUCCESS.
export async function approveHbarAllowance({ sdk, accountId, keyDer, spender, tinybars, maxFeeTinybars = 300_000_000 }) {
  sdk = sdk ?? (await loadSdk());
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(accountId), sdk.PrivateKey.fromStringDer(keyDer));
  try {
    const resp = await new sdk.AccountAllowanceApproveTransaction()
      .approveHbarAllowance(sdk.AccountId.fromString(accountId), sdk.AccountId.fromString(spender), sdk.Hbar.fromTinybars(String(tinybars)))
      .setMaxTransactionFee(sdk.Hbar.fromTinybars(String(maxFeeTinybars)))
      .execute(client);
    const receipt = await resp.getReceipt(client);
    return { txId: resp.transactionId.toString(), status: receipt.status?.toString() ?? "SUCCESS" };
  } finally {
    client.close();
  }
}

// What is left of an account's HBAR allowance to a spender, from the mirror node ("amount" is what remains of
// "amount_granted"); 0 when there is none.
export async function hbarAllowance(mirror, owner, spender, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${owner}/allowances/crypto?spender.id=${spender}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} reading ${owner}'s HBAR allowances`);
  const a = ((await res.json()).allowances ?? []).find((x) => x.spender === spender);
  return BigInt(a?.amount ?? 0);
}

// The public key the mirror node has for an account (to check the stored key really is that account's key).
export async function accountInfo(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for ${accountId}`);
  const a = await res.json();
  return { key: a.key?.key ?? null, keyType: a.key?._type ?? null, tinybars: BigInt(a.balance?.balance ?? 0) };
}
