import { DEFAULT_DECIMALS } from "@obsidion/core/constants";
import paylinkRowCopy from "@obsidion/wallet-features/paylink/paylinkRow.copy";
import { Command } from "commander";
import { parseUnits } from "viem";
import { amount, fields, note, print, shorten, shortenIf } from "../output.ts";
import {
	type CreatorAction,
	cancelPaylink,
	claimPaylink,
	createPaylink,
	DEFAULT_CLAIM_WINDOW_DAYS,
	type PaylinkStage,
	type PaylinkView,
	viewPaylink,
} from "../runtime/paylink.ts";
import { withRuntime } from "./shared.ts";

const STAGE_LINE: Record<PaylinkStage, string> = {
	building: "reading the chain",
	proving: "proving and sending",
	submitting: "mined, saving the row",
};

const reportStage = (stage: PaylinkStage) => note(STAGE_LINE[stage]);

const untilLine = (untilSec: number, nowSec: number): string => {
	const left = untilSec - nowSec;
	const at = new Date(untilSec * 1000).toLocaleString();
	if (left <= 0) return `${at} (expired)`;
	const days = Math.floor(left / 86_400);
	const hours = Math.floor((left % 86_400) / 3_600);
	return `${at} (${days ? `${days}d ` : ""}${hours}h left)`;
};

/** The creator's allowance once the link is made, as its record holds it. */
const usesLine = (usesLeft: number | undefined): string =>
	usesLeft === undefined
		? "could not be read"
		: `${usesLeft} left after this link`;

function voucherLine(voucher: boolean | undefined): string | undefined {
	if (voucher === undefined) return undefined;
	return voucher
		? "yes, a claimer without a tag can claim it"
		: "no, the claimer needs a registered tag";
}

/** The creator's row says the most; without one, the chain's nullifier and the note's window do. */
function statusLine(view: PaylinkView): string {
	const { creator, note: held, chainNow } = view;
	if (creator) return paylinkRowCopy.state[creator.status].toLowerCase();
	if (view.spent) return "claimed or cancelled";
	if (held && chainNow > held.claimableUntil) return "expired";
	if (held && chainNow < held.claimableFrom)
		return `unclaimed, opens in ${held.claimableFrom - chainNow}s`;
	return "unclaimed";
}

/** What the escrow holds: the note's amount, else what the creator's row recorded. */
function amountLine(view: PaylinkView): string | undefined {
	const token = view.creator?.row.token;
	if (view.note)
		return amount(view.note.amount, DEFAULT_DECIMALS, token?.symbol ?? "DAI");
	if (!token) return undefined;
	return amount(
		parseUnits(String(token.amount), token.decimals),
		token.decimals,
		token.symbol,
	);
}

function claimableLine(view: PaylinkView): string | undefined {
	if (view.note) return untilLine(view.note.claimableUntil, view.chainNow);
	const until = view.creator?.row.untilClaimable;
	return until ? untilLine(until, view.chainNow) : undefined;
}

const CREATOR_ACTION_LINE: Record<CreatorAction, string> = {
	cancel: "cancel it: `zkmoney paylink cancel <id>`",
	reclaim: "reclaim the funds: `zkmoney paylink cancel <id>`",
};

async function create(
	amountText: string,
	opts: {
		memo?: string;
		expires: string;
		idempotencyKey?: string;
		voucher: boolean;
		full?: boolean;
	},
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const { id, record, replayed } = await createPaylink(
			rt,
			{
				amount: amountText,
				memo: opts.memo,
				expiryDays: Number(opts.expires),
				key: opts.idempotencyKey,
				voucher: opts.voucher,
			},
			reportStage,
		);
		print(
			fields([
				["Link", record.url],
				["Id", id],
				[
					"Status",
					replayed ? "already created under this key" : record.outcome,
				],
				[
					"Amount",
					amount(BigInt(record.amountAtomic), record.decimals, record.symbol),
				],
				["Memo", record.memo],
				[
					"Claimable until",
					new Date(record.untilClaimable * 1000).toLocaleString(),
				],
				["Voucher", voucherLine(record.voucher)],
				["Funding tx", shortenIf(record.txHash, opts.full)],
				["Sponsored uses", usesLine(record.usesLeft)],
			]),
		);
		print(
			"\nAnyone with the link can claim it; share it over a private channel.",
		);
	});
}

async function status(
	text: string,
	opts: { full?: boolean },
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const view = await viewPaylink(rt, text);
		const creator = view.creator;
		print(
			fields([
				["Link", view.url],
				["Status", statusLine(view)],
				["Amount", amountLine(view)],
				["Memo", view.memo ?? creator?.row.memo],
				["Claimable until", claimableLine(view)],
				["Funding tx", shortenIf(view.fundingTxHash, opts.full)],
				["Refund tx", shortenIf(creator?.row.refundTxHash, opts.full)],
				["Created by", creator ? "this account" : undefined],
				[
					"You can",
					creator?.action ? CREATOR_ACTION_LINE[creator.action] : undefined,
				],
			]),
		);
	});
}

async function claim(
	link: string,
	opts: { full?: boolean },
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const result = await claimPaylink(rt, link, reportStage);
		print(
			fields([
				["Status", result.outcome],
				[
					"Amount",
					result.amountAtomic
						? amount(BigInt(result.amountAtomic), DEFAULT_DECIMALS, "DAI")
						: "unknown until the note syncs",
				],
				["Tx hash", shorten(result.txHash, opts.full)],
			]),
		);
	});
}

async function cancel(
	text: string,
	opts: { full?: boolean },
	cmd: Command,
): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const result = await cancelPaylink(rt, text, reportStage);
		print(
			fields([
				["Status", result.outcome],
				[
					"Recovery",
					result.kind === "cancel" ? "cancelled" : "reclaimed after expiry",
				],
				["Tx hash", shorten(result.txHash, opts.full)],
			]),
		);
	});
}

export function paylinkCommand(): Command {
	const cmd = new Command("paylink").description(
		"payment links: create, check, claim, cancel",
	);

	cmd
		.command("create <amount>")
		.description("fund a link anyone can claim into their wallet")
		.option("--memo <text>", "a note the claimer sees")
		.option(
			"--expires <days>",
			"days the link stays claimable",
			String(DEFAULT_CLAIM_WINDOW_DAYS),
		)
		.option(
			"--idempotency-key <key>",
			"a retry with the same key returns the same link",
		)
		.option("--no-voucher", "do not gift the claimer a sponsored transaction")
		.option("--full", "print full hashes")
		.action(create);

	cmd
		.command("status <id-or-link>")
		.description(
			"what the chain says about a link, and what its creator can still do",
		)
		.option("--full", "print full hashes")
		.action(status);

	cmd
		.command("claim <link>")
		.description("claim a link into this wallet")
		.option("--full", "print full hashes")
		.action(claim);

	cmd
		.command("cancel <id-or-link>")
		.description("take an unclaimed link's funds back")
		.option("--full", "print full hashes")
		.action(cancel);

	return cmd;
}
