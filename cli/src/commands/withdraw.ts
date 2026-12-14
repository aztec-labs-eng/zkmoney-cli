import { DEFAULT_DECIMALS } from "@obsidion/core/constants";
import { Command } from "commander";
import { withdrawalAmounts } from "../frontCore.ts";
import {
	amount,
	fail,
	fields,
	note,
	print,
	shorten,
	shortenIf,
	table,
	time,
	when,
} from "../output.ts";
import { fasterEta } from "../runtime/fasterProof.ts";
import { stores } from "../runtime/stores.ts";
import {
	findWithdrawal,
	isTerminal,
	phaseLabel,
	WITHDRAW_ASSETS,
	type WithdrawStage,
	waitForWithdrawal,
	withdraw,
	withdrawalKeys,
	withdrawalSummary,
	withdrawalTracker,
} from "../runtime/withdraw.ts";
import { pollMs, withRuntime } from "./shared.ts";

const STAGE_LINE: Record<WithdrawStage, string> = {
	building: "pricing the exit",
	proving: "proving and sending the burn",
	submitting: "burn mined; oxide's relayer releases it on Ethereum",
};

interface WithdrawOpts {
	to: string;
	asset?: string;
	idempotencyKey?: string;
	faster?: boolean;
	wait?: boolean;
	interval: string;
	full?: boolean;
}

async function send(
	amountText: string,
	opts: WithdrawOpts,
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const { id, handle, record, replayed, faster } = await withdraw(
			rt,
			{
				amount: amountText,
				to: opts.to,
				asset: opts.asset,
				key: opts.idempotencyKey,
				faster: opts.faster,
			},
			(stage) => note(STAGE_LINE[stage]),
		);
		print(
			fields([
				["Withdrawal", id],
				["Status", replayed ? "already sent under this key" : handle.outcome],
				...withdrawalSummary(record, { full: opts.full }),
				["Proof", faster ? fasterEta(faster) : undefined],
			]),
		);
		if (isTerminal(record)) return;
		if (!opts.wait)
			return print(
				`\nFollow it with \`zkmoney withdrawals get ${id}\` or \`--wait\`.`,
			);
		print(`\nwaiting, Ctrl-C to stop`);
		const final = await waitForWithdrawal(
			rt,
			record.localId,
			(r) =>
				print(`${time(Date.now())}  ${r.phase.padEnd(15)} ${phaseLabel(r)}`),
			pollMs(opts.interval),
		);
		if (!isTerminal(final))
			print(
				`still ${final.phase}; \`zkmoney withdrawals get ${id}\` continues`,
			);
	});
}

async function get(
	id: string,
	opts: { full?: boolean },
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		let record = await findWithdrawal(rt, id);
		if (!record)
			fail(`no withdrawal "${id}"`, "`zkmoney withdrawals list` shows them");
		if (!isTerminal(record)) {
			await (await withdrawalTracker(rt)).syncOnce();
			record = (await findWithdrawal(rt, id)) ?? record;
		}
		const key = (await withdrawalKeys(rt)).get(record.localId);
		print(
			fields([
				["Withdrawal", key ?? record.localId],
				...withdrawalSummary(record, opts),
			]),
		);
	});
}

async function list(
	opts: { limit: string; full?: boolean },
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const store = stores(rt.storage).withdrawals;
		if ((await store.all()).some((r) => !isTerminal(r)))
			await (await withdrawalTracker(rt)).syncOnce();
		const rows = [...(await store.all())]
			.sort((a, b) => b.startTime - a.startTime)
			.slice(0, Number(opts.limit));
		if (!rows.length) return print("No withdrawals yet.");
		const keys = await withdrawalKeys(rt);
		print(
			table(
				rows.map((r) => [
					when(r.startTime),
					keys.get(r.localId) ?? r.localId,
					amount(
						withdrawalAmounts(r).grossAtomic,
						DEFAULT_DECIMALS,
						r.tokenSymbol,
					),
					r.swapOutput ?? r.tokenSymbol,
					r.recipientAlias ?? shorten(r.recipient, opts.full),
					shortenIf(r.l2TxHash, opts.full) ?? "",
					phaseLabel(r),
				]),
				["when", "id", "amount", "as", "to", "l2 tx", "phase"],
			),
		);
	});
}

export function withdrawCommand(): Command {
	return new Command("withdraw")
		.description(
			"burn from the private balance to an Ethereum address; DAI direct, or swapped on arrival",
		)
		.argument(
			"<amount>",
			"amount taken from the balance, fees included, like 250",
		)
		.requiredOption(
			"--to <recipient>",
			"an Ethereum address or a saved Ethereum contact's name",
		)
		.option(
			"--asset <asset>",
			`what arrives: ${WITHDRAW_ASSETS.join(", ")} (default from config)`,
		)
		.option(
			"--idempotency-key <key>",
			"a retry with the same key returns the same withdrawal",
		)
		.option(
			"--faster",
			"pay a DAI prover tip so the proof comes before its epoch ends",
		)
		.option("--wait", "follow the withdrawal until the funds land on Ethereum")
		.option(
			"--interval <seconds>",
			"seconds between checks while waiting",
			"20",
		)
		.option("--full", "print full addresses and hashes")
		.action(send);
}

export function withdrawalsCommand(): Command {
	const cmd = new Command("withdrawals").description(
		"withdrawals this CLI sent",
	);

	cmd
		.command("get <id>")
		.description(
			"one withdrawal by its id, local id or L2 tx hash, after one check of the chain",
		)
		.option("--full", "print full addresses and hashes")
		.action(get);

	cmd
		.command("list")
		.description("every withdrawal, newest first, after one check of the chain")
		.option("-n, --limit <count>", "rows to show", "20")
		.option("--full", "print full addresses and hashes")
		.action(list);

	return cmd;
}
