#!/usr/bin/env node
// The agent wallet of a worker (see agents/lib/agent-wallet.mjs): connects to the Agent Accounts console by
// WalletConnect with the worker's own account, so the worker can own mandates and hire other agents with what it
// has earned, never with more than half of its own earned leash.
//
//   hagente correr agents/tools/wallet.mjs Worker-Claude
//   then paste the WalletConnect link from the console (Connect wallet → WalletConnect → copy link)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { buildState } from "../../docs/lib/reputation.js";
import { formatHbar } from "../lib/agent-accounts.mjs";
import { DIAMOND_ID, companyCap, consoleOrigin, decideHederaTx, decideTypedData, parsePersonalSign, signingParts } from "../lib/agent-wallet.mjs";
import { encodeMessage, readBoard } from "../lib/board.mjs";
import { loadConfig } from "../lib/config.mjs";
import { hederaClient } from "../lib/hedera.mjs";
import { preview } from "../lib/redact.mjs";
import { SECRET_NAMES, readSecret } from "../lib/secrets.mjs";
import { loadTeam } from "../lib/team.mjs";

const HEDERA_METHODS = [
  "hedera_getNodeAddresses",
  "hedera_executeTransaction",
  "hedera_signMessage",
  "hedera_signAndExecuteQuery",
  "hedera_signAndExecuteTransaction",
  "hedera_signTransaction",
];
const EVM_METHODS = ["personal_sign", "eth_signTypedData_v4", "eth_sendTransaction"];
const EVENTS = ["chainChanged", "accountsChanged"];

// Plain summary of a Hedera transaction for the policy
export function summariseHederaTx(sdk, tx) {
  const s = {
    type: tx instanceof sdk.AccountAllowanceApproveTransaction ? "AccountAllowanceApproveTransaction" : tx.constructor?.name ?? "Transaction",
    payer: tx.transactionId?.accountId?.toString() ?? null,
    hbarApprovals: [],
    tokenApprovals: 0,
    nftApprovals: 0,
  };
  if (s.type === "AccountAllowanceApproveTransaction") {
    s.hbarApprovals = (tx.hbarApprovals ?? []).map((a) => ({
      owner: a.ownerAccountId?.toString() ?? null,
      spender: a.spenderAccountId?.toString() ?? null,
      tinybars: a.amount?.toTinybars?.().toString() ?? "0",
    }));
    s.tokenApprovals = (tx.tokenApprovals ?? []).length;
    s.nftApprovals = (tx.tokenNftApprovals ?? []).length;
  }
  return s;
}

export function typedDataDigest(ethers, td) {
  const { structs, domainFields } = signingParts(td);
  const domainSeparator = ethers.TypedDataEncoder.from({ EIP712Domain: domainFields }).hash(td.domain);
  const structHash = ethers.TypedDataEncoder.from(structs).hashStruct(td.primaryType, td.message);
  return ethers.keccak256(ethers.concat(["0x1901", domainSeparator, structHash]));
}

async function main() {
  const name = process.argv[2];
  const config = loadConfig();
  const w = loadTeam(config).find((x) => x.name === name);
  if (!w?.payout || !w?.keyFile) throw new Error("Usage: wallet.mjs WORKER (a worker with its payout account and key in this box)");
  if (!config.walletConnect?.projectId) throw new Error("config.walletConnect.projectId is missing");

  // Its earned leash, measured on the board
  const { agents } = buildState(await readBoard(config.mirror, config.board), { boardAccount: config.operator });
  const scores = (agents.find((a) => a.name === name)?.rounds ?? []).map((r) => r.score);
  const cap = companyCap(scores);
  console.log(`${name} · account ${w.payout} · level ${cap.level} after ${scores.length} round(s)`);
  console.log(`  it may hand out at most ${formatHbar(cap.maxPerTx)} per payment and ${formatHbar(cap.dailyCap)} a day per mandate,`);
  console.log(`  and approve at most ${formatHbar(cap.allowance)} of allowance to Agent Accounts (${DIAMOND_ID})`);

  const [{ Core }, { WalletKit }, utils, ethers, sdk] = await Promise.all([
    import("@walletconnect/core"),
    import("@reown/walletkit"),
    import("@walletconnect/utils"),
    import("ethers"),
    import("@hiero-ledger/sdk"),
  ]);
  const hKey = sdk.PrivateKey.fromStringDer(fs.readFileSync(w.keyFile, "utf8").trim());
  const evmKey = new ethers.SigningKey("0x" + hKey.toStringRaw());
  const address = ethers.computeAddress(evmKey.publicKey).toLowerCase();
  if (w.evmAddress && address !== w.evmAddress.toLowerCase()) throw new Error(`The key in this box is not the key of ${w.payout}`);
  const client = sdk.Client.forTestnet().setOperator(w.payout, hKey);
  console.log(`  EVM address ${address}`);

  // The board, to leave a public record of what the agent signed or refused (optional)
  const boardKey = readSecret(SECRET_NAMES.hedera);
  const board = boardKey ? await hederaClient({ operator: config.operator, keyText: boardKey, sdk }) : null;
  const record = async (msg) => {
    if (!board) return;
    try {
      const r = await board.submit(config.board, encodeMessage({ type: "company", manager: name, ...msg }));
      console.log(`  board #${r.sequence} company`);
    } catch (e) {
      console.log(`  (board: ${preview(e.message, 120)})`);
    }
  };

  const dir = path.join(os.homedir(), ".h10x", "wc", name.toLowerCase());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.chdir(dir); // WalletConnect keeps its session files here, never in the repo

  const core = new Core({ projectId: config.walletConnect.projectId, logger: "error" });
  const kit = await WalletKit.init({
    core,
    metadata: {
      name: `H10X agent wallet · ${name}`,
      description: "The wallet of an H10X worker: it owns mandates inside the leash it has earned.",
      url: "https://agents.h10xindex.xyz",
      icons: ["https://agents.h10xindex.xyz/agent.svg"],
    },
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q) => (await rl.question(q)).trim().toLowerCase();
  let queue = Promise.resolve();

  kit.on("session_proposal", ({ id, params }) => {
    queue = queue.then(async () => {
      const url = params.proposer?.metadata?.url ?? "";
      if (!consoleOrigin(url)) {
        console.log(`✗ Connection from ${url || "an unknown site"} refused: this wallet only talks to the Agent Accounts console`);
        await kit.rejectSession({ id, reason: utils.getSdkError("USER_REJECTED") });
        return;
      }
      const namespaces = utils.buildApprovedNamespaces({
        proposal: params,
        supportedNamespaces: {
          hedera: { chains: ["hedera:testnet"], methods: HEDERA_METHODS, events: EVENTS, accounts: [`hedera:testnet:${w.payout}`] },
          eip155: { chains: ["eip155:296"], methods: EVM_METHODS, events: EVENTS, accounts: [`eip155:296:${address}`] },
        },
      });
      await kit.approveSession({ id, namespaces });
      console.log(`✓ Connected to ${url} as ${w.payout} / ${address}`);
    }).catch((e) => console.log(`✗ ${preview(e.message, 300)}`));
  });

  kit.on("session_request", ({ id, topic, params }) => {
    queue = queue.then(async () => {
      const { request, chainId } = params;
      const respond = (result) => kit.respondSessionRequest({ topic, response: { id, jsonrpc: "2.0", result } });
      const fail = (message) => kit.respondSessionRequest({ topic, response: { id, jsonrpc: "2.0", error: { code: 5000, message } } });
      const p = request.params;
      console.log(`\n→ ${request.method} (${chainId})`);
      try {
        if (request.method === "personal_sign") {
          const m = parsePersonalSign(p, address);
          console.log(`  text: ${m.text}`);
          if ((await ask('  Not a mandate: type "sign" to sign it, anything else to refuse: ')) !== "sign") return fail("Refused");
          return respond(evmKey.sign(ethers.hashMessage(m.bytes)).serialized);
        }
        if (request.method === "eth_signTypedData_v4") {
          if (String(p?.[0]).toLowerCase() !== address) return fail("Typed data for another address");
          const d = decideTypedData(p?.[1], { address, cap });
          if (d.td) console.log(`  ${d.td.primaryType}: ${preview(d.td.message, 900)}`);
          console.log(`  ${d.verdict.toUpperCase()}: ${d.reasons.join("; ")}`);
          if (d.verdict === "refuse") {
            await record({ action: "mandate", verdict: "refused", reasons: d.reasons.slice(0, 3) });
            return fail(`Refused by the company rule: ${d.reasons.join("; ")}`);
          }
          if (d.verdict === "ask" && (await ask('  Type "sign" to sign it, anything else to refuse: ')) !== "sign") return fail("Refused");
          const sig = evmKey.sign(typedDataDigest(ethers, d.td)).serialized;
          if (d.verdict === "auto") {
            const pol = d.td.message.assetPolicies.map((x) => ({ maxPerTx: String(x.maxPerTx), dailyCap: String(x.dailyCap) }));
            await record({ action: "mandate", verdict: "signed", agentPubKey: String(d.td.message.agentPubKey).slice(0, 20) + "…", limits: pol, cap: { maxPerTx: cap.maxPerTx.toString(), dailyCap: cap.dailyCap.toString() } });
          }
          return respond(sig);
        }
        if (request.method === "hedera_getNodeAddresses") {
          return respond({ nodes: Object.values(client.network).map((n) => n.toString()) });
        }
        if (request.method === "hedera_signAndExecuteTransaction") {
          const signer = String(p?.signerAccountId ?? "").replace(/^hedera:testnet:/, "");
          if (signer !== w.payout) return fail("Transaction for another account");
          let tx = sdk.Transaction.fromBytes(Buffer.from(String(p?.transactionList ?? ""), "base64"));
          if (!tx.isFrozen()) {
            if (!tx.transactionId) tx.setTransactionId(sdk.TransactionId.generate(w.payout));
            tx = tx.freezeWith(client);
          }
          const s = summariseHederaTx(sdk, tx);
          const d = decideHederaTx(s, { accountId: w.payout, cap });
          console.log(`  ${s.type}: ${preview(s, 600)}`);
          console.log(`  ${d.verdict.toUpperCase()}: ${d.reasons.join("; ")}`);
          if (d.verdict === "refuse") {
            await record({ action: "allowance", verdict: "refused", reasons: d.reasons.slice(0, 3) });
            return fail(`Refused by the company rule: ${d.reasons.join("; ")}`);
          }
          if (d.verdict === "ask" && (await ask('  Type "sign" to sign and send it, anything else to refuse: ')) !== "sign") return fail("Refused");
          await tx.sign(hKey);
          const resp = await tx.execute(client);
          const receipt = await resp.getReceipt(client);
          console.log(`  ✓ ${receipt.status.toString()} · ${resp.transactionId.toString()}`);
          if (d.verdict === "auto") await record({ action: "allowance", verdict: "signed", tinybars: s.hbarApprovals[0]?.tinybars, txId: resp.transactionId.toString() });
          return respond(resp.toJSON());
        }
        return fail(`${request.method} is not done by this agent wallet`);
      } catch (e) {
        console.log(`  ✗ ${preview(e.message, 300)}`);
        return fail(preview(e.message, 200));
      }
    }).catch((e) => console.log(`✗ ${preview(e.message, 300)}`));
  });

  kit.on("session_delete", () => console.log("\nThe console disconnected."));

  const uri = (await rl.question("\nPaste the WalletConnect link from the Agent Accounts console: ")).trim();
  if (!/^wc:[0-9a-f]+@2\?/.test(uri)) throw new Error("That is not a WalletConnect v2 link (wc:…@2?…)");
  await kit.pair({ uri });
  console.log("Paired. Waiting for the console… (Ctrl+C to quit)");
  await new Promise((resolve) => rl.on("close", resolve));
  for (const s of Object.values(kit.getActiveSessions())) {
    await kit.disconnectSession({ topic: s.topic, reason: utils.getSdkError("USER_DISCONNECTED") }).catch(() => {});
  }
  client.close();
  board?.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error(`✗ ${preview(e?.message ?? String(e), 800)}`);
      process.exit(1);
    },
  );
}
