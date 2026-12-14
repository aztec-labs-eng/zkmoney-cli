import { Command } from "commander";
import {
	amount,
	fields,
	note,
	print,
	shortenHex,
	shortenIf,
} from "../output.ts";
import { type SendStage, sendPayment } from "../runtime/send.ts";
import { withRuntime } from "./shared.ts";

const STAGE_LINE: Record<SendStage, string> = {
	resolving: "resolving the recipient",
	proving: "proving and sending",
	submitting: "mined, saving the row",
};

async function send(
	amountText: string,
	asset: string | undefined,
	opts: { to: string; memo?: string; idempotencyKey?: string; full?: boolean },
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const { id, record, replayed } = await sendPayment(
			rt,
			{
				amount: amountText,
				to: opts.to,
				asset,
				memo: opts.memo,
				key: opts.idempotencyKey,
			},
			(stage) => note(STAGE_LINE[stage]),
		);
		const block = record.blockNumber;
		print(
			fields([
				["Payment", id],
				["Status", replayed ? "already sent under this key" : record.outcome],
				[
					"Amount",
					amount(BigInt(record.amountAtomic), record.decimals, record.symbol),
				],
				["To", shortenHex(record.label, opts.full)],
				["Memo", record.memo],
				["Tx hash", shortenIf(record.txHash, opts.full)],
				["Block", block !== undefined ? String(block) : undefined],
			]),
		);
		if (record.outcome === "submitted")
			print(`\nThe network has it; check with \`zkmoney payments get ${id}\`.`);
	});
}

export function sendCommand(): Command {
	return new Command("send")
		.description(
			"pay a tag, a saved contact or an L2 address from the private balance",
		)
		.argument("<amount>", "amount, like 12.50")
		.argument("[asset]", "DAI, the L2 asset")
		.requiredOption(
			"--to <recipient>",
			"a tag, a saved contact's name, or a 0x L2 address",
		)
		.option("--memo <text>", "a note the recipient sees")
		.option(
			"--idempotency-key <key>",
			"a retry with the same key returns the same payment",
		)
		.option("--full", "print full addresses and hashes")
		.action(send);
}
