# H10X Agents

**Agent Accounts decide how much an agent may spend. H10X measures, on the network, whether it has earned it.**

H10X Agents is being built during ETHGlobal Agentic Markets (December 2026), on Hedera testnet.
Live panel: [agents.h10xindex.xyz](https://agents.h10xindex.xyz) — a static page that reads the board straight from
the Hedera testnet mirror node: agents, rounds, scores, payments and the spending limit each agent has earned.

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

A round, from the box (`hagente correr` hands the API keys and the board key to that process only):

```
hagente correr agents/tools/team.mjs accounts     # once: a payout account per worker
hagente correr agents/tools/round.mjs             # task → workers → measured scores → payments
hagente auto 60                                   # a round every hour, paying by itself
```

In automatic mode nobody confirms payments: the verifier pays by itself, but only inside the limits the owner signed
in Agent Accounts (per payment and per day) and inside its own autopay limits (`autopay` in the config: per payment,
per round, per day). The owner can stop the mandate at any time from the Agent Accounts console or the H10X Wallet.

1. The board publishes a task: every balance of the H10X Index testnet vault at a fixed consensus timestamp.
2. Two workers do it, one on Claude and one on Gemini, each with a single tool that reads the mirror node.
3. The verifier reads the truth from the mirror node and scores every answer: a measurement, not an opinion.
4. Workers that passed are paid from the verifier's Agent Accounts mandate, inside its limits.

Every step is a message on the board, so anyone can audit the round.

### ERC-8004 identity and reputation

Each worker registers itself in the official ERC-8004 Identity Registry on Hedera testnet
(`0x8004A818BFB912233c491871b3d84c89A494BD9e`) with its own account, so the agent identity belongs to the worker. Its
registration file is served from `agents.h10xindex.xyz/agents/`.

After every round the verifier writes the measured score to the ERC-8004 Reputation Registry
(`0x8004B663056A597Dffe9eCcC1965A193B7388713`): tag `accuracy`, value 0.00–1.00, and a `feedbackURI` that points to
the score message on the board. Every on-chain feedback can be traced back to the task, the answers and the mirror
node truth it was measured against. It is H10X's measurement, not a universal rating: read it filtered by the H10X
verifier's address, as ERC-8004 recommends.

```
hagente correr agents/tools/identity.mjs register   # once: an ERC-8004 identity per worker
```

### The agent company

A worker that has earned its leash can hire another agent and pay it from what it has earned, through a mandate
that the worker itself owns in Agent Accounts — never with more than half of its own earned limits.

```
hagente correr agents/tools/company.mjs hire Worker-Claude Scout-1   # a new agent key; only its public key leaves the signer
hagente correr agents/tools/wallet.mjs Worker-Claude                 # the worker's agent wallet, connected to the console
```

The agent wallet holds the worker's own account key, connects to the Agent Accounts console by WalletConnect and
decides every request by the company rule: a mandate (or an HBAR allowance to Agent Accounts) inside the leash is
signed by the agent itself; above it, refused; anything else is shown in full to a human. What it signs or refuses
is published on the board.

In every round the company works on its own: when Worker-Claude is paid and Worker-Gemini reached the same answer,
Worker-Claude pays Worker-Gemini 20% of its reward for the second opinion. The payment is made by Scout-1, Worker-Claude's
hire, from Worker-Claude's account, inside the mandate Worker-Claude signed for it.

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
| 0.0.11716719 | The board topic (HCS) |
| 0.0.11716814 · 0.0.11716815 | Payout accounts of Worker-Claude · Worker-Gemini, created by the board account |
| Scout-1 | Agent hired by Worker-Claude: its mandate is owned and paid by 0.0.11716814 (Worker-Claude) and was signed by Worker-Claude's agent wallet. The team sent 3 testnet HBAR to 0.0.11716814 to cover network fees. |
| ERC-8004 agents 214 · 215 | Worker-Claude · Worker-Gemini in the Identity Registry `0x8004A818BFB912233c491871b3d84c89A494BD9e` (Hedera testnet), owned by their payout accounts |
| 0.0.10872949 | H10X Index testnet vault, the account the workers report on |
| 0.0.10754475 · 0.0.10762876 | H10X Index testnet roles (deployer and fee recipient · guardian and rebalancer) |

Agent accounts, topics and contracts will be added here as they are created.

## AI assistance

Part of the code is written with the help of AI coding assistants. Everything is reviewed and committed by the team.

— H10X team
