# H10X Agents

**Agent Accounts decide how much an agent may spend. H10X measures, on the network, whether it has earned it.**

H10X Agents is being built during ETHGlobal Agentic Markets (December 2026), on Hedera testnet.
Live page: [agents.h10xindex.xyz](https://agents.h10xindex.xyz)

## Status

Work in progress. This repository starts at the beginning of the hackathon: everything in it is built during the event.

## Run (Hedera testnet)

Needs Node 22 and the Hedera Agent Accounts plugin for Claude Code, installed for the same user. The agents reuse
the plugin's local signer as it is: they never read or copy the agent key. The only npm dependency is the Hedera
SDK, for the board topic (`npm install --ignore-scripts`).

```
npm test
node agents/tools/probe.mjs   # read-only: payment tools, agent keys, mandates and limits
node agents/tools/pay.mjs --mandate NAME --to 0.0.X --hbar 0.1
```

The board is one HCS topic (JSON messages, v1) where tasks, results, scores and payments are published. Only the
board account can write to it; anyone can read it from the mirror node:

```
node agents/tools/board.mjs read 0.0.TOPIC
```

`pay.mjs` checks the mandate (allowlist, per-payment limit, what can still be spent today), asks Agent Accounts to
build the payment intent, checks every field of it (chain, contract, mandate, source, destination, amount, nonce,
expiry), shows the plan and waits until you type `pay`. Only then the agent signs.

## What existed before the hackathon

These are prior work by the same team. They are not part of this repository; it only connects to them.

- **H10X Index**: an index DTF vault on Hedera, with its website [h10xindex.xyz](https://h10xindex.xyz).
- **H10X Wallet**: the team's mobile wallet. Before the event it gained WalletConnect support for Hedera Agent Accounts, so a person can link and stop agents from it.
- **A read-only basket watcher** for the H10X Index, used as a test task for agents.

## Team accounts (testnet)

Every account listed here is controlled by the H10X team. Payments between them are tests, not revenue.

| Account | What it is |
| --- | --- |
| 0.0.11542623 | Team wallet (HashPack) |
| 0.0.11427919 | Team wallet (H10X Wallet) |
| 0.0.11696126 | H10X Agents board account: pays HCS fees, only writer of the board topic |

Agent accounts, topics and contracts will be added here as they are created.

## AI assistance

Part of the code is written with the help of AI coding assistants. Everything is reviewed and committed by the team.

— H10X team
