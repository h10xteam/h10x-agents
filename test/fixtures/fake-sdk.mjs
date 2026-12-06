// Minimal stand-in for the Hedera SDK: records what would be sent, never touches the network.
export const HEXKEY = "1f".repeat(32);
export const PUB = "02" + "aa".repeat(32);

export function fakeSdk() {
  const sent = [];
  let accounts = 0;
  const key = { publicKey: { toStringRaw: () => PUB } };
  class Tx {
    constructor(kind) {
      this.kind = kind;
      this.fields = {};
    }
    set(name, v) {
      this.fields[name] = v;
      return this;
    }
    setMaxTransactionFee(v) {
      return this.set("maxFee", v);
    }
    execute() {
      sent.push({ kind: this.kind, ...this.fields });
      const n = sent.length;
      const kind = this.kind;
      return {
        transactionId: { toString: () => `0.0.11696126@170000000${n}.0` },
        getReceipt: async () => ({
          topicId: { toString: () => "0.0.777" },
          accountId: { toString: () => `0.0.900${accounts}` },
          topicSequenceNumber: kind === "submit" ? sent.filter((s) => s.kind === "submit").length : 0,
        }),
      };
    }
  }
  class TopicCreateTransaction extends Tx {
    constructor() { super("create"); }
    setTopicMemo(v) { return this.set("memo", v); }
    setAdminKey(v) { return this.set("admin", v.toStringRaw()); }
    setSubmitKey(v) { return this.set("submit", v.toStringRaw()); }
  }
  class TopicMessageSubmitTransaction extends Tx {
    constructor() { super("submit"); }
    setTopicId(v) { return this.set("topic", v); }
    setMessage(v) { return this.set("message", v); }
  }
  class AccountCreateTransaction extends Tx {
    constructor() { super("account"); accounts++; }
    setECDSAKeyWithAlias(k) { return this.set("key", k.id); }
    setInitialBalance(v) { return this.set("initial", v); }
    setAccountMemo(v) { return this.set("memo", v); }
  }
  class ContractFunctionParameters {
    constructor() { this.list = []; }
  }
  for (const m of ["addString", "addUint256", "addInt128", "addUint8", "addBytes32", "addAddress"]) {
    ContractFunctionParameters.prototype[m] = function (v) { this.list.push([m, v instanceof Uint8Array ? `bytes${v.length}` : v]); return this; };
  }
  let nextAgentId = 41;
  class ContractExecuteTransaction extends Tx {
    constructor() { super("contract"); }
    setContractId(v) { return this.set("contractId", v); }
    setGas(v) { return this.set("gas", v); }
    setFunction(name, params) { this.set("fn", name); return this.set("params", params.list); }
    setFunctionParameters(bytes) { return this.set("data", Buffer.from(bytes).toString("hex")); }
    execute(client) {
      if (failContract) throw new Error("CONTRACT_REVERT_EXECUTED");
      const r = super.execute(client);
      const fn = this.fields.fn;
      r.getRecord = async () => ({
        contractFunctionResult: {
          logs: fn === "register"
            ? [{ topics: [Buffer.from("ddf252ad1be2c89b69c2b068fc378daa" + "952ba7f163c4a11628f55a4df523b3ef", "hex")] },
               { topics: [Buffer.from("ca52e62c367d81bb2e328eb795f7c7ba" + "24afb478408a26c0e201d155c449bc4a", "hex"), Buffer.from((++nextAgentId).toString(16).padStart(64, "0"), "hex")] }]
            : [],
        },
      });
      return r;
    }
  }
  let failContract = false;
  let generated = 0;
  // Records a consensus node would return: set with setRecord(fn(txId, pinnedNode) → record | throws)
  let recordFor = () => {
    throw new Error("RECORD_NOT_FOUND");
  };
  const asked = [];
  const acct = (id) => ({ toString: () => id });
  const hbarOf = (t) => ({ toTinybars: () => ({ toString: () => String(t) }) });
  class TransactionRecordQuery {
    setTransactionId(id) { this.txId = id; return this; }
    setIncludeChildren(v) { this.children = v; return this; }
    setNodeAccountIds(list) { this.node = list[0].toString(); return this; }
    setValidateReceiptStatus(v) { this.validate = v; return this; }
    async execute() {
      asked.push({ txId: this.txId, node: this.node ?? null, children: !!this.children });
      const r = recordFor(this.txId, this.node ?? null);
      const wrap = (x) => ({
        receipt: { status: { toString: () => x.status } },
        consensusTimestamp: { toString: () => x.at ?? "1.0" },
        transfers: (x.transfers ?? []).map(([a, t, ap]) => ({ accountId: acct(a), amount: hbarOf(t), isApproved: !!ap })),
        contractFunctionResult: x.result !== undefined ? { bytes: Buffer.from(x.result, "hex"), errorMessage: x.error ?? "" } : undefined,
        transactionFee: hbarOf(x.fee ?? 0),
      });
      return { ...wrap(r), children: (r.children ?? []).map(wrap) };
    }
  }
  class TokenAssociateTransaction extends Tx {
    constructor() { super("associate"); }
    setAccountId(v) { return this.set("account", v); }
    setTokenIds(v) { return this.set("tokens", v); }
  }
  // An x402 payment: built and signed here, submitted by the facilitator (never by us)
  class TransferTransaction {
    constructor() { this.hbar = []; this.signers = []; this.frozen = false; }
    addHbarTransfer(account, amount) { this.hbar.push([String(account), String(amount)]); return this; }
    setTransactionId(id) { this.txId = String(id); return this; }
    setNodeAccountIds(list) { this.nodes = list.map(String); return this; }
    freeze() { this.frozen = true; return this; }
    async sign(k) { this.signers.push(k?.worker ?? "operator"); return this; }
    toBytes() { return Buffer.from(JSON.stringify({ kind: "transfer", hbar: this.hbar, txId: this.txId, nodes: this.nodes, frozen: this.frozen, signers: this.signers })); }
  }
  let generatedTx = 0;
  class AccountAllowanceApproveTransaction extends Tx {
    constructor() { super("allowances"); this.fields.list = []; }
    approveTokenAllowance(token, owner, spender, amount) { this.fields.list.push([token, owner, spender, amount]); return this; }
    approveHbarAllowance(owner, spender, amount) { this.fields.list.push(["HBAR", owner, spender, amount]); return this; }
  }
  // Schedules (HIP-423): what the schedule was created with, who signed it, and deletions
  let scheduleSigners = null; // null: the keys that signed it show up; [] : none did
  let deleteError = null;
  class ScheduleCreateTransaction extends Tx {
    constructor() { super("schedule"); this.fields.signedBy = []; }
    setScheduledTransaction(t) { return this.set("inner", { kind: t.kind, ...t.fields }); }
    setPayerAccountId(v) { return this.set("payer", v); }
    setAdminKey(v) { return this.set("admin", v.toStringRaw()); }
    setExpirationTime(v) { return this.set("expires", v); }
    setWaitForExpiry(v) { return this.set("waitForExpiry", v); }
    setScheduleMemo(v) { return this.set("memo", v); }
    freezeWith() { this.fields.frozen = true; return this; }
    async sign(k) { this.fields.signedBy.push(k?.worker ?? "operator"); return this; }
    execute(client) {
      const r = super.execute(client);
      const n = sent.length;
      return {
        transactionId: r.transactionId,
        getReceipt: async () => ({ scheduleId: { toString: () => `0.0.5550${n}` }, scheduledTransactionId: { toString: () => `0.0.11696126@1796500000.${n}?scheduled` }, status: { toString: () => "SUCCESS" } }),
      };
    }
  }
  class ScheduleInfoQuery {
    setScheduleId(v) { this.id = v; return this; }
    async execute() { const list = scheduleSigners ?? [key.publicKey]; return { signers: { toArray: () => list } }; }
  }
  class ScheduleSignTransaction extends Tx {
    constructor() { super("schedule-sign"); this.fields.signedBy = []; }
    setScheduleId(v) { return this.set("id", v.toString()); }
    freezeWith() { return this; }
    async sign(k) { this.fields.signedBy.push(k?.worker ?? "operator"); return this; }
  }
  class ScheduleDeleteTransaction extends Tx {
    constructor() { super("schedule-delete"); }
    setScheduleId(v) { return this.set("id", v); }
    execute(client) {
      if (deleteError) throw Object.assign(new Error(`receipt contained error status ${deleteError}`), { status: { toString: () => deleteError } });
      return super.execute(client);
    }
  }
  return {
    setScheduleSigners(list) { scheduleSigners = list; },
    failScheduleDelete(status) { deleteError = status; },
    ScheduleCreateTransaction,
    ScheduleInfoQuery,
    ScheduleSignTransaction,
    ScheduleDeleteTransaction,
    ScheduleId: { fromString: (s) => s },
    Timestamp: { fromDate: (d) => d.toISOString() },
    setRecord(fn) { recordFor = fn; },
    TokenAssociateTransaction,
    AccountAllowanceApproveTransaction,
    TokenId: { fromString: (s) => s },
    asked,
    TransactionRecordQuery,
    TransactionId: { fromString: (s) => s, generate: (account) => `${account}@1796400${++generatedTx}.000000000` },
    TransferTransaction,
    failContracts(v = true) { failContract = v; },
    ContractFunctionParameters,
    ContractExecuteTransaction,
    ContractId: { fromString: (s) => s },
    sent,
    PrivateKey: {
      fromStringECDSA: (t) => (t === HEXKEY ? key : null),
      fromStringDer: (t) => (String(t).startsWith("der-secret") ? { worker: t, publicKey: key.publicKey } : key),
      generateECDSA: () => {
        const id = ++generated;
        return { id, toStringDer: () => `der-secret-${id}`, publicKey: { toEvmAddress: () => String(id).padStart(40, "e") } };
      },
    },
    Hbar: { fromTinybars: (t) => `${t} tinybars` },
    AccountId: { fromString: (s) => s },
    TopicId: { fromString: (s) => s },
    Client: { forTestnet: () => ({ setOperator() { return this; }, close() {}, network: { "a:50211": acct("0.0.3"), "b:50211": acct("0.0.3"), "c:50211": acct("0.0.5") } }) },
    TopicCreateTransaction,
    TopicMessageSubmitTransaction,
    AccountCreateTransaction,
  };
}
