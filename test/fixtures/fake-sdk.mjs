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
  let generated = 0;
  return {
    sent,
    PrivateKey: {
      fromStringECDSA: (t) => (t === HEXKEY ? key : null),
      fromStringDer: () => key,
      generateECDSA: () => {
        const id = ++generated;
        return { id, toStringDer: () => `der-secret-${id}`, publicKey: { toEvmAddress: () => String(id).padStart(40, "e") } };
      },
    },
    Hbar: { fromTinybars: (t) => `${t} tinybars` },
    AccountId: { fromString: (s) => s },
    TopicId: { fromString: (s) => s },
    Client: { forTestnet: () => ({ setOperator() { return this; }, close() {} }) },
    TopicCreateTransaction,
    TopicMessageSubmitTransaction,
    AccountCreateTransaction,
  };
}
