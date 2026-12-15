import { Command } from "commander";
import type {
	PaylinkTransaction,
	TokenTransaction,
	Transaction,
} from "../frontCore.ts";
import {
	amount,
	errorMessage,
	fail,
	fields,
	note,
	print,
	rpcRefusal,
	shorten,
	shortenHex,
	signed,
	table,
	time,
	when,
} from "../output.ts";
import { allowanceLine, readAllowance } from "../runtime/allowance.ts";
import type { Runtime } from "../runtime/boot.ts";
import { syncDeposits } from "../runtime/deposits.ts";
import { openSync, type SyncHandle } from "../runtime/sync.ts";
import { pollMs, withRuntime } from "./shared.ts";

/** Deposits are claimed before each pass, but a failed check must not hide the balance itself. */
async function claimDeposits(rt: Runtime): Promise<void> {
	try {
		const claimed = await syncDeposits(rt);
		if (claimed.failed)
			note(
				`note: ${claimed.failed} deposit claim(s) failed; they will be retried`,
			);
	} catch (err) {
		note(
			`note: deposits were not checked: ${rpcRefusal(err) ?? errorMessage(err)}`,
		);
	}
}

/** Runs `run` over the account's chain view, each of whose ticks claims deposits first. */
async function withSync<T>(
	cmd: Command,
	run: (rt: Runtime, sync: SyncHandle) => Promise<T>,
): Promise<T> {
	return withRuntime(cmd, async (rt) => {
		const sync = await openSync(rt);
		try {
			return await run(rt, {
				...sync,
				tick: async () => {
					await claimDeposits(rt);
					await sync.tick();
				},
			});
		} finally {
			sync.stop();
		}
	});
}

interface RowStyle {
	decimals: number;
	symbol: string;
	full: boolean;
}

/** A display amount in the token's base units. */
const toAtomic = (human: number, decimals: number): bigint =>
	BigInt(Math.round(human * 10 ** decimals));

/** Who a transfer went to or came from: a tag where the row has one, else the address. */
function counterpart(tx: TokenTransaction): string {
	if (tx.action === "send")
		return (tx as { toTag?: string }).toTag ?? tx.to ?? "";
	if (tx.from && !tx.from.startsWith("0x")) return tx.from;
	return tx.senderL2Address ?? tx.from ?? "";
}

function transferRow(tx: TokenTransaction, style: RowStyle): string[] {
	const sent = tx.action === "send";
	// The exact figure when the row has one, else its display amount.
	const atomic = tx.amountAtomic
		? BigInt(tx.amountAtomic)
		: toAtomic(tx.token?.amount ?? 0, style.decimals);
	return [
		when(tx.timestamp),
		tx.action,
		signed(sent ? -atomic : atomic, style.decimals, style.symbol),
		`${sent ? "to" : "from"} ${shortenHex(counterpart(tx), style.full)}`,
		shorten(tx.txHash, style.full),
		tx.status,
	];
}

/**
 * A link's row. The stored action words predate direct links; what the row did is the create, the
 * claim, or the creator taking an unclaimed link back.
 */
function linkRow(tx: PaylinkTransaction, style: RowStyle): string[] {
	const created = tx.action === "Pay To Email";
	const claimed = tx.action === "Claim With Email";
	const atomic = tx.token
		? toAtomic(tx.token.amount, style.decimals)
		: undefined;
	const outcome = (): string => {
		if (created && tx.isRefunded) return "cancelled";
		return created && tx.isClaimed ? "claimed" : tx.status;
	};
	return [
		when(tx.timestamp),
		created ? "paylink" : claimed ? "claimed" : "reclaimed",
		atomic === undefined
			? ""
			: signed(created ? -atomic : atomic, style.decimals, style.symbol),
		tx.memo ?? "",
		shorten(tx.txHash, style.full),
		outcome(),
	];
}

/** One line per history row: when, what, how much, who, hash, status. */
function txRow(tx: Transaction, style: RowStyle): string[] {
	switch (tx.action) {
		case "send":
		case "receive":
			return transferRow(tx, style);
		case "Pay To Email":
		case "Claim With Email":
		case "Claim Back":
		case "Refunded":
		case "Claimed":
			return linkRow(tx, style);
		default:
			return [
				when(tx.timestamp),
				tx.action,
				"",
				tx.description ?? "",
				shorten(tx.txHash, style.full),
				tx.status,
			];
	}
}

const styleOf = (sync: SyncHandle, full?: boolean): RowStyle => ({
	decimals: sync.token.decimals,
	symbol: sync.token.symbol,
	full: !!full,
});

async function balance(_opts: unknown, cmd: Command): Promise<void> {
	await withSync(cmd, async (rt, sync) => {
		await sync.tick();
		const held = await sync.readBalance();
		if (held === undefined)
			fail(
				"the balance could not be read",
				"the node may be behind; try again",
			);
		const head = await rt.node.getBlockNumber();
		const allowance = await readAllowance(rt).catch(() => undefined);
		print(
			fields([
				["Balance", amount(held, sync.token.decimals, sync.token.symbol)],
				["As of", `block ${head}, ${time(Date.now())}`],
				[
					"Sponsored uses",
					allowance ? allowanceLine(allowance.state) : "could not be read",
				],
			]),
		);
	});
}

async function txs(
	opts: { limit: string; sent?: boolean; received?: boolean; full?: boolean },
	cmd: Command,
): Promise<void> {
	await withSync(cmd, async (_rt, sync) => {
		await sync.tick();
		const rows = (await sync.list())
			.filter((t) => !opts.sent || t.action === "send")
			.filter((t) => !opts.received || t.action === "receive")
			.slice(0, Number(opts.limit));
		if (!rows.length) return print("No transactions yet.");
		const style = styleOf(sync, opts.full);
		print(table(rows.map((t) => txRow(t, style))));
	});
}

/** Prints each balance change and each row's new status once; the first call only takes stock of the rows. */
function watchReporter(sync: SyncHandle, style: RowStyle) {
	const seen = new Set<string>();
	let lastBalance: bigint | undefined;
	const reportBalance = async () => {
		const held = await sync.readBalance();
		if (held === undefined || held === lastBalance) return;
		const delta =
			lastBalance === undefined
				? ""
				: `  (${signed(held - lastBalance, style.decimals, style.symbol)})`;
		print(
			`${time(Date.now())}  balance  ${amount(held, style.decimals, style.symbol)}${delta}`,
		);
		lastBalance = held;
	};
	return async (first: boolean) => {
		await reportBalance();
		const rows = (await sync.list()).sort((a, b) => a.timestamp - b.timestamp);
		for (const tx of rows) {
			const key = `${rowKey(tx)}:${tx.status}`;
			if (seen.has(key)) continue;
			seen.add(key);
			if (first) continue;
			const [, action, value, who, hash, status] = txRow(tx, style);
			print(
				`${time(Date.now())}  ${action.padEnd(8)} ${value} ${who}  ${hash}  ${status}`,
			);
		}
	};
}

/**
 * What `watch` tells rows apart by: the tx hash, or the row's own id for a tx's later transfers,
 * which the scan files under `<hash>:<n>`.
 */
const rowKey = (tx: Transaction): string =>
	tx.id.toLowerCase().startsWith(`${tx.txHash.toLowerCase()}:`)
		? tx.id
		: tx.txHash;

/** Runs `tick` every `intervalMs` until the process is told to stop. */
function untilInterrupted(tick: () => void, intervalMs: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setInterval(tick, intervalMs);
		const stop = () => {
			clearInterval(timer);
			resolve();
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});
}

async function watch(
	opts: { interval: string; once?: boolean; full?: boolean },
	cmd: Command,
): Promise<void> {
	await withSync(cmd, async (_rt, sync) => {
		const report = watchReporter(sync, styleOf(sync, opts.full));
		await sync.tick();
		await report(true);
		if (opts.once) return;
		print(`watching every ${opts.interval}s, Ctrl-C to stop`);
		await untilInterrupted(() => {
			sync
				.tick()
				.then(() => report(false))
				.catch((err: unknown) =>
					print(`${time(Date.now())}  sync failed: ${errorMessage(err)}`),
				);
		}, pollMs(opts.interval));
	});
}

export function balanceCommand(): Command {
	return new Command("balance")
		.description("the private balance, after one sync")
		.action(balance);
}

export function txsCommand(): Command {
	return new Command("txs")
		.description("transaction history, newest first")
		.option("-n, --limit <count>", "rows to show", "20")
		.option("--sent", "sends only")
		.option("--received", "receives only")
		.option("--full", "print full addresses and hashes")
		.action(txs);
}

export function watchCommand(): Command {
	return new Command("watch")
		.description(
			"keep syncing and print each balance change and transaction as it lands",
		)
		.option("--interval <seconds>", "seconds between checks", "15")
		.option("--once", "sync once, print what changed, exit")
		.option("--full", "print full addresses and hashes")
		.action(watch);
}
