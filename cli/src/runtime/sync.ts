/**
 * The wallet's chain view for the CLI: front-core's `WalletSyncCoordinator` over the file store,
 * which scans the account's own Transfer events, writes verified history rows and the balance at
 * each synced anchor. `balance` and `txs` take one pass; `watch` keeps passing.
 */
import {
  WalletSyncCoordinator,
  balanceScope,
  createTagForwardResolver,
  loadRecords,
  operationRows,
  resolveTagViaRegistry,
  type Contact,
  type ContactsByL2,
  type RegistryTagResolutionOpts,
  type Transaction,
  type Transfers,
  type BalanceStore,
} from "../frontCore.ts"
import { createWalletSyncSource } from "@obsidion/sdk"
import type { Runtime } from "./boot.ts"
import { stores } from "./stores.ts"

export function registryOpts(rt: Runtime): RegistryTagResolutionOpts {
  return {
    publicClient: rt.l1,
    manifestUrl: rt.config.oxide.manifestUrl,
    portal: rt.config.addressOverrides.portal ?? rt.config.oxide.portal,
    network: rt.network,
    expectedGitSha: rt.config.oxide.expectedGitSha,
    tuple: rt.tuple,
  }
}

/** The id front-core stamps on records of this network: the wallet's rollup address. */
export const networkIdOf = (rt: Pick<Runtime, "wallet">): string =>
  rt.wallet.networkId.toLowerCase()

function contactsByL2(contacts: { all(): Promise<readonly Contact[]> }): ContactsByL2 {
  return {
    async findByL2Address(addr) {
      const needle = addr.toLowerCase()
      const match = (await contacts.all()).find(
        (e) =>
          e.tag &&
          (e.addressKind ?? "aztec-l2") === "aztec-l2" &&
          e.address.toLowerCase() === needle,
      )
      return match?.tag ? { tag: match.tag } : null
    },
  }
}

export interface SyncHandle {
  coordinator: WalletSyncCoordinator
  transactions: Transfers
  balances: BalanceStore
  scope: string
  token: { address: string; symbol: string; decimals: number }
  readBalance(): Promise<bigint | undefined>
  /** Every row: the chain's, then this device's own transfers. */
  list(): Promise<Transaction[]>
  tick(): Promise<void>
  stop(): void
}

export async function openSync(rt: Runtime): Promise<SyncHandle> {
  const { account } = await rt.account()
  const tokenService = await rt.tokenService()
  const token = await tokenService.fetchTokenInformation()
  const networkId = networkIdOf(rt)
  const { transfers, balances, contacts, operations } = stores(rt.storage)
  const scope = balanceScope(rt.network, account.getCompleteAddress().toString())
  const tag = (await rt.account()).unlocked.file.identity?.tag
  const coordinator = new WalletSyncCoordinator({
    now: () => Date.now(),
    db: rt.storage.db(),
    source: createWalletSyncSource({
      readBalances: async () => ({
        balances: { [token.address]: await tokenService.readBalanceAssumingSynced() },
        readAt: { [token.address]: Date.now() },
      }),
      // The token's immutables are stored before the first event read runs its sync.
      prepareToken: async () => {
        await tokenService.getTokenContract()
      },
      wallet: rt.wallet,
      tokenAddress: token.address,
      accountAddress: account.getAddress().toString(),
    }),
    transactionStore: transfers,
    operations,
    tags: createTagForwardResolver((t) => resolveTagViaRegistry(t, registryOpts(rt))),
    contacts: contactsByL2(contacts),
    token: { address: token.address, symbol: token.symbol, decimals: token.decimals },
    balance: { store: balances, scope, tokenAddress: token.address },
    transactions: transfers.view,
  })
  const context = {
    accountAddress: account.getAddress().toString(),
    accountTag: tag ?? account.getAddress().toString(),
    networkId,
  }
  const stop = new AbortController()
  return {
    coordinator,
    transactions: transfers,
    balances,
    scope,
    token,
    async readBalance() {
      const entries = await loadRecords(balances.view)
      const needle = token.address.toLowerCase()
      return entries.find((e) => e.scope === scope && e.token.toLowerCase() === needle)?.atomic
    },
    async list() {
      await operations.ready
      const own = operationRows(operations.view.get()).records
      return [...(await transfers.all()), ...own].sort((a, b) => b.timestamp - a.timestamp)
    },
    async tick() {
      await coordinator.pass(context, { full: true, signal: stop.signal })
    },
    stop: () => stop.abort(),
  }
}
