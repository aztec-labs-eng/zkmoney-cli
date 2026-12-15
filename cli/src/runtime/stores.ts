/**
 * front-core's engine stores over the CLI's store file, each opened once per file. The web wallet
 * opens the same stores in its account session; the CLI opens only the ones its commands read.
 */
import {
	type BalanceStore,
	type Contacts,
	createBalanceStore,
	createContacts,
	createNameClaims,
	createOperations,
	createPaylinks,
	createRegistrations,
	createSipaDeposits,
	createTransfers,
	createWithdrawals,
	type NameClaims,
	type Operations,
	type Paylinks,
	type RegistrationStore,
	type SipaDeposits,
	type Transfers,
	type Withdrawals,
} from "../frontCore.ts";
import type { FileStorageAdapter } from "../storage.ts";

export interface Stores {
	contacts: Contacts;
	withdrawals: Withdrawals;
	deposits: SipaDeposits;
	registrations: RegistrationStore;
	nameClaims: NameClaims;
	transfers: Transfers;
	operations: Operations;
	paylinks: Paylinks;
	balances: BalanceStore;
}

const now = () => Date.now();
const opened = new WeakMap<FileStorageAdapter, Partial<Stores>>();

function lazy<K extends keyof Stores>(
	storage: FileStorageAdapter,
	key: K,
	open: () => Stores[K],
): Stores[K] {
	let stores = opened.get(storage);
	if (!stores) {
		stores = {};
		opened.set(storage, stores);
	}
	const held: Stores[K] = stores[key] ?? open();
	stores[key] = held;
	return held;
}

/** The account's stores. Older CLI builds kept front-core's legacy keys in this file; each store migrates them. */
export function stores(storage: FileStorageAdapter): Stores {
	const db = storage.db();
	const legacy = { db: storage, scope: null };
	const self: Stores = {
		get contacts() {
			return lazy(storage, "contacts", () => createContacts({ db, now }));
		},
		get withdrawals() {
			return lazy(storage, "withdrawals", () => createWithdrawals({ db, now }));
		},
		get deposits() {
			return lazy(storage, "deposits", () =>
				createSipaDeposits({ db, legacy, account: true, now }),
			);
		},
		get registrations() {
			return lazy(storage, "registrations", () =>
				createRegistrations({
					db,
					legacy: storage,
					deposits: self.deposits,
					account: true,
					now,
				}),
			);
		},
		get nameClaims() {
			return lazy(storage, "nameClaims", () => createNameClaims({ db }));
		},
		get transfers() {
			return lazy(storage, "transfers", () => createTransfers({ db, now }));
		},
		get operations() {
			return lazy(storage, "operations", () =>
				createOperations({ db, legacy, transfers: self.transfers, now }),
			);
		},
		get paylinks() {
			return lazy(storage, "paylinks", () =>
				createPaylinks({ db, transfers: self.transfers }),
			);
		},
		get balances() {
			return lazy(storage, "balances", () => createBalanceStore({ db, now }));
		},
	};
	return self;
}
