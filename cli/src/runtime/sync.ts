/**
 * The wallet's chain view for the CLI: front-core's `accountScanner` over the file store, which
 * scans the account's own Transfer events, writes verified history rows and the balance at each
 * synced anchor. `balance` and `txs` take one pass; `watch` keeps passing.
 */

import { createWalletSyncSource } from "@obsidion/sdk";
import {
	accountScanner,
	balanceScope,
	type Contact,
	type ContactsByL2,
	createTagForwardResolver,
	loadRecords,
	operationRows,
	type RegistryTagResolutionOpts,
	resolveTagViaRegistry,
	type Transaction,
} from "../frontCore.ts";
import type { Runtime } from "./boot.ts";
import { stores } from "./stores.ts";

export function registryOpts(rt: Runtime): RegistryTagResolutionOpts {
	return {
		publicClient: rt.l1,
		manifestUrl: rt.config.oxide.manifestUrl,
		portal: rt.config.addressOverrides.portal ?? rt.config.oxide.portal,
		network: rt.network,
		expectedGitSha: rt.config.oxide.expectedGitSha,
		tuple: rt.tuple,
	};
}

/** The id front-core stamps on records of this network: the wallet's rollup address. */
export const networkIdOf = (rt: Pick<Runtime, "wallet">): string =>
	rt.wallet.networkId.toLowerCase();

function contactsByL2(contacts: {
	all(): Promise<readonly Contact[]>;
}): ContactsByL2 {
	return {
		async findByL2Address(addr) {
			const needle = addr.toLowerCase();
			const match = (await contacts.all()).find(
				(e) =>
					e.tag &&
					(e.addressKind ?? "aztec-l2") === "aztec-l2" &&
					e.address.toLowerCase() === needle,
			);
			return match?.tag ? { tag: match.tag } : null;
		},
	};
}

export interface SyncHandle {
	token: { address: string; symbol: string; decimals: number };
	/** The balance the last pass stored; undefined before any pass wrote one. */
	readBalance(): Promise<bigint | undefined>;
	/** Every row, newest first: the chain's, then this device's own transfers. */
	list(): Promise<Transaction[]>;
	/**
	 * One pass up to the chain head. It rejects when a read or a write failed or the balance could
	 * not be recorded; a transfer whose row cannot be filled in yet waits for a later pass.
	 */
	tick(): Promise<void>;
	stop(): void;
}

export async function openSync(rt: Runtime): Promise<SyncHandle> {
	const { account, unlocked } = await rt.account();
	const tokenService = await rt.tokenService();
	const token = await tokenService.fetchTokenInformation();
	const accountAddress = account.getAddress().toString();
	const { transfers, balances, contacts, operations } = stores(rt.storage);
	const scope = balanceScope(
		rt.network,
		account.getCompleteAddress().toString(),
	);
	const scanner = accountScanner({
		now: () => Date.now(),
		db: rt.storage.db(),
		source: createWalletSyncSource({
			readBalances: async () => ({
				balances: { [token.address]: await tokenService.getBalance() },
				readAt: { [token.address]: Date.now() },
			}),
			// The token's immutables are stored before the first event read runs its sync.
			prepareToken: async () => {
				await tokenService.getTokenContract();
			},
			wallet: rt.wallet,
			tokenAddress: token.address,
			accountAddress,
			// Verifies a transfer's paylink lane against the escrow its keys derive. Without it the
			// lane is dropped, and a link claimed on another device reads as a plain receive.
			contractService: rt.contractService,
		}),
		transactionStore: transfers,
		operations,
		tags: createTagForwardResolver((t) =>
			resolveTagViaRegistry(t, registryOpts(rt)),
		),
		contacts: contactsByL2(contacts),
		token: {
			address: token.address,
			symbol: token.symbol,
			decimals: token.decimals,
		},
		balance: { store: balances, scope, tokenAddress: token.address },
	});
	const context = {
		accountAddress,
		accountTag: unlocked.file.identity?.tag ?? accountAddress,
		networkId: networkIdOf(rt),
	};
	const stop = new AbortController();
	return {
		token,
		async readBalance() {
			const entries = await loadRecords(balances.view);
			const needle = token.address.toLowerCase();
			return entries.find(
				(e) => e.scope === scope && e.token.toLowerCase() === needle,
			)?.atomic;
		},
		async list() {
			await operations.ready;
			const own = operationRows(operations.view.get()).records;
			return [...(await transfers.all()), ...own].sort(
				(a, b) => b.timestamp - a.timestamp,
			);
		},
		async tick() {
			const result = await scanner.pass(context, { signal: stop.signal });
			if (result.error !== undefined) throw result.error;
			if (!result.complete && !result.deferred)
				throw new Error("the sync could not record the balance");
		},
		stop: () => stop.abort(),
	};
}
