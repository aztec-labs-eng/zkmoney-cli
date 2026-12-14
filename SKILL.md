---
name: zkmoney-cli
description: Operate a zk.money wallet from the terminal or from an agent - register a tag, receive deposits from Ethereum, check the balance and history, pay tags, withdraw to Ethereum, bridge USDC or USDT to other chains, make and claim paylinks. Use when a task says "zk.money", "zkmoney", "pay <tag>", "deposit address", or needs private payments on Aztec mainnet.
---

# zkmoney CLI

`zkmoney` is a node CLI over the zk.money wallet SDK. It talks to Ethereum mainnet and Aztec mainnet by default, keeps its account under `~/.zkmoney/<profile>/` and each rollup's PXE and records under `~/.zkmoney/<profile>/rollup-<version>/`, and prints plain text meant to be read; there is no JSON mode. Amounts are decimal strings in the asset's units (`"12.50"`), never base units.

Install it on macOS or Linux (needs Node.js 22 or later and a signed-in `gh`) with `gh release download -R aztec-labs-eng/zkmoney-cli -p install.sh -O - | sh`, which puts `zkmoney` in `~/.local/bin`. From a source checkout (see the README), `cli/bin/zkmoney.mjs <command>` runs it from source. Add `ZKMONEY_DEBUG=1` to see the SDK's own logs.

The Aztec node each profile names sits behind a gateway key: save it once per profile (see Networks) before the first command that touches the chain.

## Networks

| Profile | Chains | Config profile |
| --- | --- | --- |
| `mainnet` (default) | Ethereum and Aztec mainnet | `https://cdn.zk.money/profiles/v6/current.json` |
| `staging` | Ethereum and Aztec mainnet, on the staging deployment | `https://cdn.staging.zk.money/profiles/v6/current.json` |
| `dev` | Sepolia and Aztec testnet | `https://cdn.dev.zk.money/profiles/v6/current.json` |

The config profile carries the node, the L1 RPC, the account service and the contracts. It does not carry the key for Aztec Labs' node gateway, which answers 403 without one, so save each profile's key once. Also set your own Ethereum RPC: each profile's public one answers only recent blocks, and `balance`, deposits and registration scan older logs. Every setting but `profile` is kept per profile:

```sh
zkmoney --profile mainnet config set node.apiKey <mainnet node key>
zkmoney --profile mainnet config set l1.rpc <an Ethereum RPC that serves historical logs>
zkmoney --profile dev config set node.apiKey <testnet node key>
zkmoney --profile dev config set l1.rpc <a Sepolia RPC that serves historical logs>
zkmoney config set profile dev         # use dev from now on; `zkmoney config unset profile` returns to mainnet
```

The CLI builds against zkmoney v0.1.32. It reads the per-type SIPA factories that release's manifest publishes: deposit addresses come from the deposit factory and registration addresses from the registration factory. The mainnet account service does not serve some countries and regions; from one of those, `register` stops at the claim with a 403 and says so.

`--profile` picks a profile for one command and `ZKMONEY_PROFILE` for a shell. Each profile keeps its own account and settings under `~/.zkmoney/<profile>/`, staging too although it shares mainnet's chains, so its first use starts with `account init`. `node.url` can point at any other Aztec node on the same network instead, with no key: Aztec's public ones are `https://aztec-mainnet.drpc.org` and `https://aztec-testnet.drpc.org`.

The testnet key is the Preview environment's variable: `gh variable get WEB_WALLET_PREVIEW_NODE_API_KEY --env Preview -R aztec-labs-eng/zkmoney`. The mainnet key is the production wallet's `WEB_WALLET_NODE_API_KEY` secret; staging's profile names the same node, so it takes the same key.

**Testing against mainnet** moves real funds, so keep amounts small:

```sh
zkmoney --profile mainnet config set node.apiKey <mainnet node key>
zkmoney --profile mainnet config set l1.rpc <Ethereum RPC URL>
export ZKMONEY_PASSPHRASE=…            # seals the key file; every later command needs it
zkmoney account init --key file        # back up ~/.zkmoney/mainnet/account.json with the passphrase
zkmoney register <tag>                 # send the printed amount in DAI, USDC or USDT to the printed address
zkmoney register <tag> --wait
zkmoney balance
zkmoney send 1 DAI --to <another tag> --idempotency-key smoke-1
zkmoney withdraw 1 --to 0x… --idempotency-key smoke-wd-1 --wait
```

## Before anything: an account

```sh
zkmoney account init            # security key if one is plugged in, else a key file
zkmoney account init --key file # force a key file (what an unattended agent uses)
zkmoney account show
```

A key-file account is sealed when `ZKMONEY_PASSPHRASE` is set at init; the same variable opens it later. A security-key account asks for a touch on every signature and is the same passkey the web wallet would use, so the browser can open it too.

The account is a new zk.money account. It cannot drive an account whose passkey lives in a browser or phone, because that key never leaves its authenticator.

An account without a registered tag can receive (sends to its L2 address, vouchered paylinks) but cannot send, withdraw, create paylinks or deposit addresses: every one of those is paid for by the tag's sponsorship. Register first when the agent needs to spend.

## Getting funds in

**Register a tag** (a name like `alice`, paid for by an L1 deposit of 15 DAI, or 5 DAI when the account holds an earned waiver):

```sh
zkmoney register alice                       # prints the deposit address, the amount, the hold deadline
zkmoney register alice --fund --wait         # fund from ZKMONEY_L1_PRIVATE_KEY and wait for the name
zkmoney register status
```

Send the printed amount in DAI, USDC or USDT (TST on testnet) to the printed address from any Ethereum wallet or exchange, in one transfer, before the hold deadline. A relayer sweeps it, the name goes live, and the remainder above the fee becomes the opening balance. `register status` tells you which step it is at.

**Receive without a tag or later on:**

```sh
zkmoney deposits create --asset USDC --amount 50   # a fresh address; the asset and amount are the request you hand out
zkmoney deposits get <address>
zkmoney deposits list
```

Each address takes DAI, USDC or USDT on mainnet (TST on testnet), once. Anything else sent there needs manual recovery. The depositor pays the sweep fee printed by `create`; the rest is credited in DAI on Aztec. Credit lands after the relayer sweeps and the next `balance` or `watch` tick claims it.

## Reading state

```sh
zkmoney balance                 # one sync, then the private balance and the sponsored uses left
zkmoney account allowance       # the sponsored allowance: uses left, most per window, when it refills
zkmoney txs [-n 20] [--sent|--received] [--full]
zkmoney watch [--interval 15] [--once]   # a line per balance change, receive, send
```

`watch` polls; a payment shows within one interval plus block time. Keep only one long-running `watch` per account.

Every send, withdrawal, bridge, paylink and deposit address is paid for by the deployment's ClaimFPC out of the account's allowance on the registered rail: on mainnet 100 sponsored transactions per window of 1 day. `account allowance` reads it and sends nothing. Before the account's first sponsored transaction it reads "100, opens on the first sponsored transaction": that transaction subscribes the account and spends the first use. A window renews only once its uses run out: the first sponsored transaction after the window's day has passed starts a new one.

## Paying

```sh
zkmoney send 12.50 DAI --to bob --idempotency-key req-42 [--memo "invoice 42"]
zkmoney payments get req-42
zkmoney payments list
```

`--to` takes a saved contact name, a bare tag, or a full L2 address. The only L2 asset is DAI; other assets are refused. Always pass `--idempotency-key`: a retry with the same key returns the earlier payment instead of paying twice, and the key is the payment id `payments get` takes. Statuses: `pending`, `mined`, `failed`.

## Withdrawing to Ethereum

```sh
zkmoney withdraw 100 --to 0xabc… [--asset DAI|USDC|USDT|ETH] [--faster] --idempotency-key wd-7 [--wait]
zkmoney withdrawals get wd-7
zkmoney withdrawals list
```

A DAI withdrawal pays the address directly; USDC, USDT and ETH go through a swap on L1 and pay what the swap returns (mainnet only). The payout waits for the rollup to prove the burn's block, which takes minutes on mainnet and can take much longer on testnet. With `ZKMONEY_PREDICATE_VERIFICATION_HASH`, `ZKMONEY_PREDICATE_CHAIN` and `ZKMONEY_PREDICATE_API_KEY` set, the recipient address is screened first, and a refused address fails before anything is burned; with none of them set, nothing is screened. `withdrawals get` shows the phase from burn to payout and the L1 hash once paid. `--faster` pays a DAI prover tip so the burn's proof comes before its epoch ends, whatever asset arrives, and prints the wait with and without the tip.

## Bridging to another chain

```sh
zkmoney bridges quote 100 --to 0xabc… --chain base [--asset USDC|USDT] [--via across|cctp] [--faster]   # price it, send nothing
zkmoney bridge 100 --to 0xabc… --chain base [--asset USDC|USDT] [--via across|cctp] [--faster] --idempotency-key br-1 [--wait]
zkmoney bridges get br-1
zkmoney bridges list
zkmoney bridges routes                    # every chain, and what Across and CCTP deliver there
zkmoney bridges recover br-1 [--to 0x…]   # free an escrow nobody ran, or one Across refunded
```

A bridge is a withdrawal into an escrow on Ethereum (mainnet only). Oxide's relayer releases the burn to the escrow and runs it; the escrow swaps the DAI to USDC or USDT on Curve's 3pool, and Across delivers it to `--to` on `--chain`. `bridges quote` and `bridges routes` still show CCTP, but `bridge` sends only through Across: the wallet's burn memo, which lets a restored wallet find the escrow, has no CCTP form, so `--via cctp` is refused. `--asset` defaults to USDC where a route delivers it, else USDT. Without `--via` the CLI quotes every Across route to that chain and takes the one that delivers the most. `--to` is an address on the destination chain or a saved Ethereum contact; on `hyperCore` it is the Hyperliquid account, which pays 1 USDC on its first deposit. The fees are the withdrawal's own, a DAI tip for whoever runs the escrow, and the bridge's fee. The output says what arrives at a 1:1 swap and at the swap's 1% floor. `--faster` pays a DAI prover tip for an early proof, as on `withdraw`. `bridges get` follows a bridge from burn to arrival. If the relayer never runs the escrow, `bridges recover` runs it. If Across refunds a deposit it could not fill, the refund sits in the escrow, and `bridges recover --to <address>` sends it to Ethereum. Both need `ZKMONEY_L1_PRIVATE_KEY` for gas. The escrow factories come from the oxide manifest, and `addresses.acrossBridgeEscrowFactory` and `addresses.cctpBridgeEscrowFactory` override it.

`bridges quote` prices a bridge exactly as `bridge` would, and sends nothing. It never unlocks the account, signs, sends a transaction, claims a deposit or writes to `~/.zkmoney`, so it needs no passphrase and runs before `account init`. The amount is the DAI spent, fees included. The quote lists each fee: the withdrawal's release tip and the executor's fee, the prover tip with `--faster`, the escrow's run, the bridge's fee, and the destination's activation fee (HyperCore's 1 USDC on a new account's first deposit). It then shows what arrives at a 1:1 swap and at the swap's floor, and the proof's wait with and without a prover tip; the wait needs the node key, and shows as unknown without it. Every quote carries the time it was priced. An amount too small for the fees, a bridge's limits or the destination's minimum is refused with the reason. Prices move with gas and the bridges' fees, so `bridge` prices the route again when it submits, and that is the price it commits to.

## Paylinks

```sh
zkmoney paylink create 5 [--memo "coffee"] --idempotency-key pl-1   # prints the link to share
zkmoney paylink create 5 --no-voucher                             # the claimer must have a tag
zkmoney paylink status <id or link>
zkmoney paylink claim <link>          # claims into this account
zkmoney paylink cancel <id>           # refunds an unclaimed link, once its window allows
```

A link carries a voucher by default: one sponsored transaction from the creator's allowance, so an account without a tag can claim it. The link and its voucher take two of the allowance's uses; an account not yet subscribed holds the whole allowance, since the create subscribes it. When the voucher cannot be attached, `create` stops and says why, and makes nothing; `--no-voucher` makes the link without one. The output prints the sponsored uses left after the link. A link opens for claims about a minute after it is created, by chain time; `claim` says how long to wait.

## Contacts

```sh
zkmoney contacts add bob --tag bob          # resolves the tag now and pins its address
zkmoney contacts add cold --eth 0xabc…      # an Ethereum address for withdrawals
zkmoney contacts list
zkmoney contacts remove bob
```

## Settings

```sh
zkmoney config show                       # value and source of every setting
zkmoney config set node.url https://…     # pin one for this profile; flag > env > file > profile
zkmoney config unset node.url
```

Keys: `profile`, `profileUrl`, `node.url`, `node.apiKey`, `l1.rpc`, `accountService.url`, `addresses.{registry,portal,token,claimFpc,acrossBridgeEscrowFactory,cctpBridgeEscrowFactory}`, `defaults.{asset,withdrawAsset}`. `profile` is kept for the home (`~/.zkmoney/config.json`); `config set` keeps every other key for the profile in use (`~/.zkmoney/<profile>/config.json`). Environment equivalents are `ZKMONEY_<KEY>` (`ZKMONEY_NODE_URL`, `ZKMONEY_L1_RPC`, …). `--home <dir>` moves everything.

## Reading the output

- Every command exits non-zero on failure and prints `error: <what happened>` and, when there is one, a second line with what to do.
- Addresses and hashes are shortened (`0xdf41…9449`); `--full` prints them whole.
- Times are local; amounts carry their asset (`12.50 DAI`).
- A line starting with `note:` is advisory and goes to stderr.

## Limits to keep in mind

- Per-transaction cap and a shared daily deposit bucket apply on mainnet; an over-cap deposit sits at its address until recovered, and an over-cap send fails at send.
- A registration deposit must arrive before the 7-day hold ends.
- One process should own the account's PXE at a time; run `watch` in one terminal and issue `send` from the same store, not two concurrent long-running processes.
