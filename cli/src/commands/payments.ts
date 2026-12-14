import { createNode } from "@obsidion/sdk";
import { Command } from "commander";
import {
	amount,
	fail,
	fields,
	print,
	shortenHex,
	shortenIf,
	table,
	when,
} from "../output.ts";
import { Records } from "../runtime/records.ts";
import {
	PAYMENT_KIND,
	type PaymentRecord,
	paymentStatus,
} from "../runtime/send.ts";
import { openStorage } from "./shared.ts";

/** The records and a node client, without a PXE: enough to read a payment back. */
async function open(cmd: Command) {
	const { config, storage } = await openStorage(cmd);
	return {
		records: new Records(storage),
		node: createNode(config.nodeUrl.value, config.nodeApiKey),
	};
}

const paid = (r: PaymentRecord) =>
	amount(BigInt(r.amountAtomic), r.decimals, r.symbol);

async function get(
	id: string,
	opts: { full?: boolean },
	cmd: Command,
): Promise<void> {
	const { records, node } = await open(cmd);
	const record = await records.get<PaymentRecord>(PAYMENT_KIND, id);
	if (!record)
		fail(`no payment "${id}"`, "`zkmoney payments list` shows the ids");
	const { status, detail } = await paymentStatus({ node }, record);
	const r = record.result;
	const block = r?.blockNumber;
	print(
		fields([
			["Payment", record.key],
			["Status", detail ? `${status}: ${detail}` : status],
			["Amount", r ? paid(r) : undefined],
			["To", r ? shortenHex(r.label, opts.full) : undefined],
			["Memo", r?.memo],
			["Tx hash", shortenIf(r?.txHash, opts.full)],
			["Block", block !== undefined ? String(block) : undefined],
			["Created", when(record.createdAt)],
		]),
	);
}

async function list(
	opts: { limit: string; full?: boolean },
	cmd: Command,
): Promise<void> {
	const { records } = await open(cmd);
	const rows = (await records.list<PaymentRecord>(PAYMENT_KIND)).slice(
		0,
		Number(opts.limit),
	);
	if (!rows.length) return print("No payments yet.");
	print(
		table(
			await Promise.all(
				rows.map(async (record) => {
					const r = record.result;
					const { status } = await paymentStatus(undefined, record);
					return [
						when(record.createdAt),
						record.key,
						r ? paid(r) : "",
						r ? shortenHex(r.label, opts.full) : "",
						shortenIf(r?.txHash, opts.full) ?? "",
						status,
					];
				}),
			),
			["when", "id", "amount", "to", "tx", "status"],
		),
	);
}

export function paymentsCommand(): Command {
	const cmd = new Command("payments").description(
		"payments this CLI sent, by id",
	);

	cmd
		.command("get <id>")
		.description(
			"one payment: its outcome on the chain, amount, recipient and hash",
		)
		.option("--full", "print full addresses and hashes")
		.action(get);

	cmd
		.command("list")
		.description("every payment, newest first")
		.option("-n, --limit <count>", "rows to show", "20")
		.option("--full", "print full addresses and hashes")
		.action(list);

	return cmd;
}
