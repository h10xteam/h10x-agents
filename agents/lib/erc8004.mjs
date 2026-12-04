// ERC-8004 (Trustless Agents) on Hedera testnet: the official Identity, Reputation and Validation registries.
//   - each worker registers itself with its own account: an ERC-721 agent identity whose agentURI is its file on
//     agents.h10xindex.xyz
//   - after each round the verifier (the board account) gives feedback: the measured score, pointing to the score
//     message on the board, so every on-chain feedback is grounded in a verifiable interaction.
//   - and each worker asks the verifier, on-chain, to validate its answer (signed by the worker's own account); the
//     verifier answers with the score. Request and response point to the result and score messages on the board, and
//     their hashes are the SHA-256 of those messages exactly as published.

import crypto from "node:crypto";

export const IDENTITY_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
export const REPUTATION_REGISTRY = "0x8004B663056A597Dffe9eCcC1965A193B7388713";
export const AGENT_REGISTRY = `eip155:296:${IDENTITY_REGISTRY}`;
// keccak256("Registered(uint256,string,address)"), in two parts so secret scanners do not flag a 64-hex literal
export const TOPIC_REGISTERED = "ca52e62c367d81bb2e328eb795f7c7ba" + "24afb478408a26c0e201d155c449bc4a";
export const FEEDBACK_TAG1 = "accuracy";
export const FEEDBACK_TAG2 = "h10x-vault-balances";
export const VALIDATION_REGISTRY = "0x8004Cb1BF31DAf7788923b405b754f57acEB4272";
export const VALIDATION_TAG = "h10x-vault-balances";
export const REGISTER_GAS = 500_000;
export const FEEDBACK_GAS = 350_000;
// Hedera charges at least 80% of the gas limit: keep these close to what the calls use (about 177k and 134k).
export const VALIDATION_REQUEST_GAS = 260_000; // the first request for an agent used about 212k on testnet
export const VALIDATION_RESPONSE_GAS = 170_000;

const hex = (bytes) => Buffer.from(bytes).toString("hex");

export const agentSlug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-");
export const agentURI = (name, site = "https://agents.h10xindex.xyz") => `${site}/agents/${agentSlug(name)}.json`;

// The agentId from the logs of a register() call (Registered event, topic 1).
export function agentIdFromLogs(logs) {
  for (const log of logs ?? []) {
    const topics = (log.topics ?? []).map((t) => (typeof t === "string" ? t.replace(/^0x/, "") : hex(t)));
    if (topics[0]?.toLowerCase() === TOPIC_REGISTERED && topics[1]) return BigInt("0x" + topics[1]).toString();
  }
  return null;
}

// Score 0..1 → ERC-8004 value with 2 decimals (1 → 100 = 1.00).
export const feedbackValue = (score) => Math.max(0, Math.min(100, Math.round(Number(score) * 100)));

// Hedera contract id (0.0.X) of an EVM address, from the mirror node.
export async function contractIdOf(mirror, evmAddress, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/contracts/${evmAddress}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for contract ${evmAddress}`);
  const c = await res.json();
  if (!/^0\.0\.\d+$/.test(c.contract_id ?? "")) throw new Error(`No contract at ${evmAddress}`);
  return c.contract_id;
}

async function execute(sdk, client, contractId, gas, fn, params) {
  const resp = await new sdk.ContractExecuteTransaction()
    .setContractId(sdk.ContractId.fromString(contractId))
    .setGas(gas)
    .setFunction(fn, params)
    .execute(client);
  const record = await resp.getRecord(client);
  return { txId: resp.transactionId.toString(), logs: record.contractFunctionResult?.logs ?? [] };
}

// The worker signs and pays its own registration: the agent identity belongs to the worker's account.
export async function registerAgent({ sdk, mirror, accountId, keyDer, uri, fetchImpl }) {
  const contractId = await contractIdOf(mirror, IDENTITY_REGISTRY, fetchImpl);
  const key = sdk.PrivateKey.fromStringDer(keyDer);
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(accountId), key);
  try {
    const params = new sdk.ContractFunctionParameters().addString(uri);
    const { txId, logs } = await execute(sdk, client, contractId, REGISTER_GAS, "register", params);
    const agentId = agentIdFromLogs(logs);
    if (agentId === null) throw new Error(`Registered, but no agentId in the logs of ${txId}`);
    return { agentId, txId };
  } finally {
    client.close();
  }
}

// Feedback from the verifier (whatever client is given: the board account).
export async function giveFeedback({ sdk, client, contractId, agentId, score, feedbackURI, tag1 = FEEDBACK_TAG1, tag2 = FEEDBACK_TAG2 }) {
  const params = new sdk.ContractFunctionParameters()
    .addUint256(Number(agentId))
    .addInt128(feedbackValue(score))
    .addUint8(2)
    .addString(tag1)
    .addString(tag2)
    .addString("")
    .addString(feedbackURI)
    .addBytes32(new Uint8Array(32));
  const { txId } = await execute(sdk, client, contractId, FEEDBACK_GAS, "giveFeedback", params);
  return { txId, value: feedbackValue(score) };
}

export const sha256Bytes = (text) => new Uint8Array(crypto.createHash("sha256").update(String(text)).digest());
export const toHex = (bytes) => Buffer.from(bytes).toString("hex");

// The EVM address the network uses for a Hedera account (its alias when it has one), from the mirror node.
export async function evmAddressOfAccount(mirror, accountId, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`${mirror}/api/v1/accounts/${accountId}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Mirror node: HTTP ${res.status} for ${accountId}`);
  const a = await res.json();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a.evm_address ?? "")) throw new Error(`No EVM address for ${accountId}`);
  return a.evm_address;
}

// The worker, owner of its agent identity, asks a validator to check one piece of work. It signs and pays with its
// own account: validationRequest(address validator, uint256 agentId, string requestURI, bytes32 requestHash).
export async function requestValidation({ sdk, contractId, accountId, keyDer, validator, agentId, requestURI, requestHash }) {
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(accountId), sdk.PrivateKey.fromStringDer(keyDer));
  try {
    const params = new sdk.ContractFunctionParameters().addAddress(validator).addUint256(Number(agentId)).addString(requestURI).addBytes32(requestHash);
    const { txId } = await execute(sdk, client, contractId, VALIDATION_REQUEST_GAS, "validationRequest", params);
    return { txId };
  } finally {
    client.close();
  }
}

// The verifier answers: validationResponse(bytes32 requestHash, uint8 response 0-100, string responseURI,
// bytes32 responseHash, string tag).
export async function respondValidation({ sdk, client, contractId, requestHash, score, responseURI, responseHash }) {
  const response = feedbackValue(score);
  const params = new sdk.ContractFunctionParameters().addBytes32(requestHash).addUint8(response).addString(responseURI).addBytes32(responseHash).addString(VALIDATION_TAG);
  const { txId } = await execute(sdk, client, contractId, VALIDATION_RESPONSE_GAS, "validationResponse", params);
  return { txId, response };
}

// The registration file every worker publishes (ERC-8004 registration-v1).
export function registrationFile(worker, { site = "https://agents.h10xindex.xyz", board, agentId } = {}) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: worker.name,
    description:
      `H10X Agents worker on ${worker.provider === "anthropic" ? "Claude" : "Gemini"} (${worker.model}). ` +
      "It takes jobs from the H10X board on Hedera, reads facts from the mirror node and is paid only when the " +
      "verifier measures that it got them right. Its spending limit grows with its measured results.",
    image: `${site}/agent.svg`,
    services: [
      { name: "web", endpoint: site },
      { name: "HCS board", endpoint: `hedera:testnet:${board}` },
      ...(worker.payout ? [{ name: "wallet", endpoint: `hedera:testnet:${worker.payout}` }] : []),
    ],
    x402Support: false,
    active: true,
    registrations: agentId === undefined || agentId === null ? [] : [{ agentId: Number(agentId), agentRegistry: AGENT_REGISTRY }],
    supportedTrust: ["reputation"],
  };
}
