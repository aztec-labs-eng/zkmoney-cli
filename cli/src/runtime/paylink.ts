/**
 * Direct payment links: an escrow this account funds that whoever holds the link claims, with the
 * ClaimFPC sponsoring both legs. The link is a bearer secret and carries no amount; chain says what
 * the escrow holds. The creator's history row keeps the refund material, so a cancel needs only the
 * link and the keys. Email-locked links are not handled here.
 */

import { AztecAddress } from "@aztec-labs/stdlib/aztec-address";
import {
	DEFAULT_CONTRACTS,
	PAYLINK_GRACE_PERIOD_SECONDS,
	SECONDS_IN_A_DAY,
} from "@obsidion/core/constants";
import {
	type ClaimSponsorContext,
	decodePaylinkInline,
	encodePaylinkInline,
	nextOperationId,
	type ObsidionAccount,
	type PaylinkNoteView,
	type PaylinkParams,
	PaylinkService,
	paylinkVoucherUses,
	type TokenService,
	UnknownRailError,
} from "@obsidion/sdk";
import { formatUnits } from "viem";
import {
	allowanceCovers,
	canCancelAt,
	isPaylinkInRefundWindow,
	type LinkFacts,
	type PaylinkRecord as LinkRecord,
	linkIdFor,
	loadRecords,
	type PaylinkStatusKind,
	type PaylinkTransaction,
	paylinkRefundEligibility,
	paylinkStatusFor,
	paylinkWindows,
	readPaylinkNote,
	type TokenInTxService,
	type TransactionStatus,
} from "../frontCore.ts";
import { errorMessage, fail } from "../output.ts";
import { type Allowance, allowanceLine, readAllowance } from "./allowance.ts";
import type { Runtime } from "./boot.ts";
import { Records } from "./records.ts";
import {
	type ParsedAmount,
	parseSendAmount,
	refuseInterrupted,
	sponsorOrFail,
} from "./send.ts";
import { claimSponsorRail, noteSubscribed, RAIL_VOUCHER } from "./sponsor.ts";
import { stores } from "./stores.ts";
import { type Submission, trackSubmission } from "./submission.ts";
import { networkIdOf } from "./sync.ts";
import { requireTeeSigner } from "./tee.ts";

export const PAYLINK_KIND = "paylink";
/** How long a link stays claimable when the creator picks no expiry. */
export const DEFAULT_CLAIM_WINDOW_DAYS = 30;
const NOTE_READ_TIMEOUT_MS = 20_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
	});
	return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

export type PaylinkStage = "building" | "proving" | "submitting";

const MAINNET_ORIGIN = "https://wallet.zk.money";
/** Each deployment's web wallet, by the profile's directory. */
const WALLET_ORIGINS: Record<string, string> = {
	mainnet: MAINNET_ORIGIN,
	staging: "https://wallet.staging.zk.money",
	dev: "https://wallet.dev.zk.money",
	sandbox: "http://localhost:5173",
};

/** The web wallet a link opens in; the CLI claims links from any origin. */
export function walletOrigin(dir: string, env = process.env): string {
	return (
		env.ZKMONEY_WALLET_URL?.replace(/\/$/, "") ??
		WALLET_ORIGINS[dir] ??
		MAINNET_ORIGIN
	);
}

export const linkUrl = (dir: string, fragment: string) =>
	`${walletOrigin(dir)}/link#${fragment}`;

/** A pasted link, from any host, or a bare fragment. */
export function parseLink(text: string): {
	fragment: string;
	params: PaylinkParams;
} {
	const t = text.trim();
	const fragment = t.includes("#") ? t.slice(t.indexOf("#") + 1) : t;
	try {
		if (!fragment) throw new Error("empty");
		return { fragment, params: decodePaylinkInline(fragment) };
	} catch {
		fail(
			`"${text}" is not a payment link`,
			"paste the whole link, or the part after #",
		);
	}
}

export const isEmailLink = (params: PaylinkParams) =>
	params.paylinkType === DEFAULT_CONTRACTS.paylinkEmail;

export async function latestChainSeconds(
	rt: Pick<Runtime, "node">,
): Promise<number> {
	const header = (await rt.node.getBlockData("latest"))?.header;
	if (!header) fail("the node has no block yet");
	return Number(header.globalVariables.timestamp);
}

async function paylinkService(rt: Runtime): Promise<PaylinkService> {
	const { account } = await rt.account();
	return new PaylinkService(
		rt.wallet,
		account,
		await rt.tokenService(),
		rt.contractService,
		await requireTeeSigner(rt),
	);
}

/** Status reads need no account and no signer; placeholders keep them runnable without the keys. */
function statusService(rt: Runtime): PaylinkService {
	const sender = {
		getAddress: () => AztecAddress.ZERO,
	} as unknown as ObsidionAccount;
	return new PaylinkService(
		rt.wallet,
		sender,
		{} as TokenService,
		rt.contractService,
	);
}

/** The link this account created that `params` names; the link store keeps each one this CLI made. */
export async function creatorRowFor(
	rt: Pick<Runtime, "storage">,
	params: PaylinkParams,
	account?: string,
): Promise<LinkRecord | undefined> {
	const link = await stores(rt.storage).paylinks.get(linkIdFor(params));
	return link &&
		(account === undefined || link.obsidionAccountAddress === account)
		? link
		: undefined;
}

/** The link's funding as its record shows it: sent once a hash is on it. */
const fundingStatus = (link: Pick<LinkRecord, "txHash">): TransactionStatus =>
	link.txHash ? "success" : "pending";

/** Whether the creator can still refund the link, its funding reading `funding`. */
const refundable = (
	row: LinkFacts,
	funding: TransactionStatus,
	nowSec: number,
) =>
	paylinkRefundEligibility(
		{
			...row,
			emailPaymentAction: "Pay To Email",
			status: funding,
		} as PaylinkTransaction,
		nowSec,
	).eligible;

/** The wallet token as a link and its claim's or refund's row show it. */
async function linkToken(
	rt: Runtime,
	human: number | undefined,
): Promise<TokenInTxService> {
	const token = await (await rt.tokenService()).fetchTokenInformation();
	return {
		symbol: token.symbol,
		name: token.name,
		address: token.address,
		logo: "",
		amount: human ?? 0,
		decimals: token.decimals,
		price: 1,
		hasUnknownAmount: human === undefined,
	};
}

/** A claim's or refund's operation, carrying what its row shows. */
async function beginPayout(
	rt: Runtime,
	kind: "paylink-claim" | "paylink-refund",
	operationId: string,
	params: PaylinkParams,
	amount: { atomic: bigint; human: number } | undefined,
): Promise<void> {
	await stores(rt.storage).operations.begin({
		operationId,
		flow: kind,
		summary: kind === "paylink-claim" ? "Paylink claim" : "Paylink refund",
		kind,
		payload: {
			networkId: networkIdOf(rt),
			token: await linkToken(rt, amount?.human),
			amountAtomic: String(amount?.atomic ?? 0n),
			flavor: "direct",
			linkId: linkIdFor(params),
		},
	});
}

/** Past the submit boundary the operation stays sent for the chain; before it, it fails. */
async function operationFailure(
	rt: Runtime,
	operationId: string,
	submission: Pick<Submission, "survived">,
): Promise<{ inFlight: string } | undefined> {
	const inFlight = await submission.survived(rt.node);
	if (inFlight) return { inFlight };
	await stores(rt.storage)
		.operations.apply(operationId, { type: "failed", at: Date.now() })
		.catch(() => {});
	return undefined;
}

const settle = (rt: Runtime, operationId: string, txHash: string) =>
	stores(rt.storage)
		.operations.apply(operationId, { type: "settled", at: Date.now(), txHash })
		.catch(() => {});

export interface PaylinkRecord {
	fragment: string;
	url: string;
	amountAtomic: string;
	decimals: number;
	symbol: string;
	memo?: string;
	/** The funding tx; absent when the deposit went out without its receipt. */
	txHash?: string;
	untilClaimable: number;
	/** Whether the link carries a sponsored transaction, so an account without a tag can claim it. */
	voucher?: boolean;
	/** Sponsored transactions the creator holds once the link and its voucher are spent, when known. */
	usesLeft?: number;
	outcome: "mined" | "submitted";
}

/**
 * What the allowance holds once a link is made: the create spends one use, a subscribe included,
 * and its voucher one more. Undefined when the read cannot say, such as a stored zero that renews.
 */
export function usesAfter(
	allowance: Pick<Allowance, "state" | "left">,
	voucher: boolean,
): number | undefined {
	if (
		allowance.left === undefined ||
		allowance.state.kind === "renewal-unknown"
	)
		return undefined;
	return Math.max(0, allowance.left - (voucher ? 2 : 1));
}

/**
 * The voucher a link made now gifts, or why it cannot. The deployment must offer the voucher rail,
 * and the creator's allowance must cover the create and the gift it spends: two uses. A creator not
 * yet subscribed on the registered rail subscribes in the create batch and holds the whole
 * allowance, as the web wallet counts it. A stored zero counts as none.
 */
async function voucherDecision(
	rt: Runtime,
): Promise<
	| { voucher: ClaimSponsorContext; allowance: Allowance }
	| { voucher?: undefined; reason: string; allowance?: Allowance }
> {
	let voucher: ClaimSponsorContext;
	try {
		voucher = (await claimSponsorRail(rt, RAIL_VOUCHER)).sponsor;
	} catch (err) {
		if (err instanceof UnknownRailError)
			return { reason: "this deployment's ClaimFPC offers no voucher rail" };
		return {
			reason: `the voucher rail could not be read: ${errorMessage(err)}`,
		};
	}
	let allowance: Allowance;
	try {
		allowance = await readAllowance(rt);
	} catch (err) {
		return {
			reason: `the sponsored allowance could not be read: ${errorMessage(err)}`,
		};
	}
	if (!allowanceCovers(allowance.state, 2))
		return {
			reason: `the sponsored allowance does not cover the link and its voucher (${allowanceLine(allowance.state)})`,
			allowance,
		};
	return { voucher, allowance };
}

/**
 * The voucher rail a new link rides and the allowance read before the link spends from it. A link
 * asked to carry a voucher that cannot be attached stops here.
 */
async function voucherFor(
	rt: Runtime,
	wanted: boolean,
): Promise<{ rail?: ClaimSponsorContext; allowance?: Allowance }> {
	if (!wanted)
		return { allowance: await readAllowance(rt).catch(() => undefined) };
	const decision = await voucherDecision(rt);
	if (!decision.voucher)
		fail(
			`the link cannot carry a voucher: ${decision.reason}`,
			"make it with --no-voucher, and the claimer then needs a registered tag",
		);
	return { rail: decision.voucher, allowance: decision.allowance };
}

export const newPaylinkId = () =>
	`link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const linkOf = (dir: string, params: PaylinkParams) => {
	const fragment = encodePaylinkInline(params);
	return { fragment, url: linkUrl(dir, fragment) };
};

/** Writes a link's row over any earlier one for the same link. */
async function putLink(rt: Runtime, row: LinkRecord): Promise<void> {
	const { paylinks } = stores(rt.storage);
	await rt.storage.db().write(async (w) => {
		if (await paylinks.get(row.id, w)) await paylinks.remove(row.id, w);
		await paylinks.put(row, w);
	});
}

/** The link row an operation wrote, once its deposit was prepared. */
async function linkOfOperation(rt: Runtime, operationId: string) {
	const [held] = await loadRecords(
		stores(rt.storage).paylinks.where("operation", operationId.toLowerCase()),
	);
	return held;
}

/** A link to fund: its inputs, parsed and in range. */
interface PaylinkPlan {
	amount: ParsedAmount;
	memo?: string;
	windowSeconds: bigint;
	/** Whether the link carries a voucher; one that cannot be attached stops the link. */
	voucher: boolean;
}

/**
 * Funds a planned link: the operation first, the link's row as soon as its secrets exist, then the
 * deposit. A deposit that throws past the submit boundary is returned as submitted, since the link
 * it funds is already on record.
 */
async function fundPaylink(
	rt: Runtime,
	plan: PaylinkPlan,
	onStage: (stage: PaylinkStage) => void,
): Promise<PaylinkRecord> {
	const { amount, memo } = plan;
	const tokenService = await rt.tokenService();
	const token = await tokenService.fetchTokenInformation();
	const { unlocked, account } = await rt.account();
	const balance = await tokenService.getBalance();
	if (balance < amount.atomic) fail("the balance does not cover the link");
	const svc = await paylinkService(rt);
	const sponsor = await sponsorOrFail(rt, unlocked.file.identity?.tag);
	const { rail: voucherRail, allowance } = await voucherFor(rt, plan.voucher);
	const windows = paylinkWindows(
		BigInt(await latestChainSeconds(rt)),
		plan.windowSeconds,
		PAYLINK_GRACE_PERIOD_SECONDS,
	);
	const operationId = nextOperationId("paylink-create");
	const { operations, paylinks } = stores(rt.storage);
	await Promise.all([operations.ready, paylinks.ready]);
	const linkedToken = await linkToken(rt, Number(amount.text));
	await operations.begin({
		operationId,
		flow: "paylink-create",
		summary: `$${amount.text} paylink`,
	});
	// What the link's row holds before its secrets exist.
	const draft = {
		timestamp: Date.now(),
		operationId,
		networkId: networkIdOf(rt),
		kind: "paylink-create" as const,
		amountAtomic: amount.atomic,
		token: linkedToken,
		tokenAddress: linkedToken.address,
		flavor: "direct" as const,
		obsidionAccountAddress: account.getAddress().toString(),
		...(memo !== undefined ? { memo } : {}),
		fromClaimable: Number(windows.fromClaimable),
		untilClaimable: Number(windows.untilClaimable),
		refundableUntil: Number(windows.refundableUntil),
	};
	const usesLeft = allowance && usesAfter(allowance, voucherRail !== undefined);
	const base = {
		voucher: voucherRail !== undefined,
		...(usesLeft !== undefined ? { usesLeft } : {}),
		amountAtomic: amount.atomic.toString(),
		decimals: token.decimals,
		symbol: token.symbol,
		memo,
		untilClaimable: Number(windows.untilClaimable),
	};
	let link: { fragment: string; url: string } | undefined;
	// The operation and the link take the hash in one write, before the node takes the tx.
	const submission = trackSubmission(async (txHash) => {
		const held = await linkOfOperation(rt, operationId);
		await rt.storage.db().write(async (w) => {
			if (held) await paylinks.apply(held.id, { type: "sent", txHash }, w);
			await operations.apply(operationId, { type: "sent", txHash }, w);
		});
	});
	try {
		onStage("proving");
		await operations.apply(operationId, { type: "proving", at: Date.now() });
		const params = await svc.createSponsoredPaylink(
			{
				amount: amount.atomic,
				token: tokenService.tokenAddress,
				window: windows,
				memo,
				senderTag: unlocked.file.identity?.tag,
				masterSecret: unlocked.masterSecret,
				...(voucherRail ? { voucher: { railId: voucherRail.railId } } : {}),
			},
			sponsor,
			{
				operationId,
				onTxHash: submission.onTxHash,
				// The link exists before the deposit proves: its row carries it from here.
				onPrepared: async (prepared) => {
					link = linkOf(rt.config.dir, prepared);
					await putLink(rt, {
						...draft,
						payToEmailSecret: prepared.secret.toString(),
						fallbackSecret: prepared.fallbackSecret.toString(),
						paylink: link.url,
						id: linkIdFor(prepared),
					});
				},
			},
		);
		if (sponsor.subscribe) noteSubscribed(account, sponsor);
		onStage("submitting");
		link = linkOf(rt.config.dir, params);
		const held = await linkOfOperation(rt, operationId);
		if (held)
			await paylinks
				.apply(held.id, { type: "funded", paylink: link.url })
				.catch(() => {});
		await settle(rt, operationId, params.txHash);
		return { ...base, ...link, txHash: params.txHash, outcome: "mined" };
	} catch (err) {
		const failure = await operationFailure(rt, operationId, submission);
		if (failure && link)
			return {
				...base,
				...link,
				txHash: failure.inFlight,
				outcome: "submitted",
			};
		throw err;
	} finally {
		await submission.stop();
	}
}

export async function createPaylink(
	rt: Runtime,
	input: {
		amount: string;
		memo?: string;
		expiryDays?: number;
		key?: string;
		voucher?: boolean;
	},
	onStage: (stage: PaylinkStage) => void,
): Promise<{ id: string; record: PaylinkRecord; replayed: boolean }> {
	const id = input.key ?? newPaylinkId();
	const records = new Records(rt.storage);
	await refuseInterrupted(
		records,
		PAYLINK_KIND,
		id,
		"check `zkmoney txs`, then use a new key",
	);
	onStage("building");
	const token = await (await rt.tokenService()).fetchTokenInformation();
	const amount = parseSendAmount(input.amount, token.decimals);
	const memo = input.memo?.trim() || undefined;
	const expiryDays = input.expiryDays ?? DEFAULT_CLAIM_WINDOW_DAYS;
	if (!Number.isInteger(expiryDays) || expiryDays < 1)
		fail("the expiry is whole days, at least 1");
	const windowSeconds = BigInt(expiryDays) * SECONDS_IN_A_DAY;
	if (windowSeconds <= PAYLINK_GRACE_PERIOD_SECONDS)
		fail(
			`the claim window must outlast the ${PAYLINK_GRACE_PERIOD_SECONDS}s grace period`,
		);
	const voucher = input.voucher !== false;
	const { result, replayed } = await records.once<PaylinkRecord>(
		PAYLINK_KIND,
		id,
		{ amount: amount.atomic.toString(), memo, expiryDays, voucher },
		() => fundPaylink(rt, { amount, memo, windowSeconds, voucher }, onStage),
	);
	return { id, record: result, replayed };
}

/** A link by its record id, else as pasted. */
export async function linkFor(
	rt: Pick<Runtime, "storage">,
	text: string,
): Promise<{
	fragment: string;
	params: PaylinkParams;
	record?: PaylinkRecord;
}> {
	const known = await new Records(rt.storage).get<PaylinkRecord>(
		PAYLINK_KIND,
		text.trim(),
	);
	if (known?.result)
		return { ...parseLink(known.result.fragment), record: known.result };
	if (known)
		fail(
			`link "${text}" was never created`,
			known.error ?? "the process was interrupted",
		);
	return parseLink(text);
}

export type CreatorAction = "cancel" | "reclaim";

/**
 * Which recovery the creator's row offers: cancel while a refund can still land before the window
 * shuts, reclaim once the link expired, nothing while only the recipient can move the funds.
 */
export function creatorAction(
	row: LinkFacts & Pick<LinkRecord, "txHash">,
	nowSec: number,
	status: PaylinkStatusKind,
	funding: TransactionStatus = fundingStatus(row),
): CreatorAction | undefined {
	if (status !== "awaitingClaim" && status !== "expired") return undefined;
	if (!refundable(row, funding, nowSec)) return undefined;
	if (!isPaylinkInRefundWindow(row, nowSec)) return "reclaim";
	return canCancelAt(row.refundableUntil ?? 0, nowSec) ? "cancel" : undefined;
}

export interface PaylinkView {
	fragment: string;
	url: string;
	/** The nullifier is spent: claimed, or refunded by the creator. */
	spent: boolean;
	note?: PaylinkNoteView;
	memo?: string;
	fundingTxHash?: string;
	chainNow: number;
	/** This account's create row and what it can still do. */
	creator?: {
		row: LinkRecord;
		status: PaylinkStatusKind;
		action?: CreatorAction;
	};
}

export async function viewPaylink(
	rt: Runtime,
	text: string,
): Promise<PaylinkView> {
	const { fragment, params, record } = await linkFor(rt, text);
	if (isEmailLink(params))
		fail("this is an email-locked link; the CLI handles direct links only");
	const svc = statusService(rt);
	const [spent, chainNow] = await Promise.all([
		svc.isPaylinkClaimed(params),
		latestChainSeconds(rt),
	]);
	const view: PaylinkView = {
		fragment,
		url: record?.url ?? linkUrl(rt.config.dir, fragment),
		spent,
		chainNow,
		fundingTxHash: record?.txHash,
	};
	if (!spent) {
		try {
			// The note read waits for the PXE to sync to the tip; bounded so it cannot hang the status.
			const resolved = await withTimeout(
				svc.resolveLink(params),
				NOTE_READ_TIMEOUT_MS,
			);
			view.note = resolved.note;
			view.memo = resolved.memo;
			view.fundingTxHash ??= resolved.txHash;
		} catch {
			// Unreadable is not spent: the nullifier said unclaimed, only the amount is missing.
		}
	}
	const row = await creatorRowFor(rt, params);
	if (row) {
		// A spent escrow this account neither claimed nor refunded here was claimed by its recipient.
		if (spent && !row.isClaimed && !row.isRefunded && !row.refundTxHash)
			await stores(rt.storage)
				.paylinks.apply(row.id, {
					type: "claimed",
					at: Date.now(),
					epoch: row.reorgEpoch,
					refundInFlight: false,
					by: "chain",
				})
				.catch(() => {});
		const current = (await creatorRowFor(rt, params)) ?? row;
		const status = paylinkStatusFor(current, chainNow);
		view.creator = {
			row: current,
			status,
			action: creatorAction(current, chainNow, status),
		};
	}
	return view;
}

/** The link's own voucher as a sponsor, when its escrow still holds one; undefined when spent or the rail is unknown. */
async function linkVoucher(
	rt: Runtime,
	params: PaylinkParams,
): Promise<ClaimSponsorContext | undefined> {
	let sponsor: ClaimSponsorContext;
	try {
		sponsor = (await claimSponsorRail(rt, RAIL_VOUCHER)).sponsor;
	} catch (err) {
		if (err instanceof UnknownRailError) return undefined;
		throw err;
	}
	const uses = await paylinkVoucherUses(
		{ wallet: rt.wallet, contractService: rt.contractService, sponsor },
		params,
	);
	return uses > 0 ? sponsor : undefined;
}

/** Who pays for the claim: this account's own rail, else the voucher the creator gifted the link. */
async function claimRail(
	rt: Runtime,
	params: PaylinkParams,
	tag: string | undefined,
): Promise<{ sponsor: ClaimSponsorContext; voucher?: ClaimSponsorContext }> {
	try {
		return { sponsor: await sponsorOrFail(rt, tag) };
	} catch (err) {
		const voucher = await linkVoucher(rt, params).catch(() => undefined);
		if (!voucher) throw err;
		return { sponsor: voucher, voucher };
	}
}

export interface ClaimResult {
	txHash: string;
	amountAtomic?: string;
	outcome: "mined" | "submitted";
}

export async function claimPaylink(
	rt: Runtime,
	text: string,
	onStage: (stage: PaylinkStage) => void,
): Promise<ClaimResult> {
	onStage("building");
	const { params } = parseLink(text);
	if (isEmailLink(params))
		fail("this is an email-locked link; the CLI claims direct links only");
	const { unlocked, account } = await rt.account();
	const svc = await paylinkService(rt);
	if (await svc.isPaylinkClaimed(params))
		fail("this link was already claimed or cancelled");
	const { sponsor, voucher } = await claimRail(
		rt,
		params,
		unlocked.file.identity?.tag,
	);
	const token = await (await rt.tokenService()).fetchTokenInformation();
	const note = await readPaylinkNote(svc, params);
	const chainNow = await latestChainSeconds(rt);
	if (note && chainNow < note.claimableFrom)
		fail(
			`the link opens in ${note.claimableFrom - chainNow}s`,
			"try again in a moment",
		);
	if (note && chainNow > note.claimableUntil) fail("this link has expired");
	const operationId = nextOperationId("paylink-claim");
	await beginPayout(
		rt,
		"paylink-claim",
		operationId,
		params,
		note && {
			atomic: note.amount,
			human: Number(formatUnits(note.amount, token.decimals)),
		},
	);
	const { operations } = stores(rt.storage);
	const submission = trackSubmission(async (txHash) => {
		await operations.apply(operationId, { type: "sent", txHash });
	});
	try {
		onStage("proving");
		await operations.apply(operationId, { type: "proving", at: Date.now() });
		const txHash = await svc.claimSponsoredPaylink(params, sponsor, {
			operationId,
			onTxHash: submission.onTxHash,
			...(voucher ? { voucher: { railId: voucher.railId } } : {}),
		});
		if (sponsor.subscribe) noteSubscribed(account, sponsor);
		onStage("submitting");
		await settle(rt, operationId, txHash);
		const own = await creatorRowFor(
			rt,
			params,
			account.getAddress().toString(),
		);
		if (own)
			await stores(rt.storage)
				.paylinks.apply(own.id, {
					type: "claimed",
					at: Date.now(),
					epoch: own.reorgEpoch,
					refundInFlight: false,
					by: "self",
				})
				.catch(() => {});
		return { txHash, amountAtomic: note?.amount.toString(), outcome: "mined" };
	} catch (err) {
		const failure = await operationFailure(rt, operationId, submission);
		if (failure)
			return {
				txHash: failure.inFlight,
				amountAtomic: note?.amount.toString(),
				outcome: "submitted",
			};
		throw err;
	} finally {
		await submission.stop();
	}
}

export interface CancelResult {
	txHash: string;
	kind: CreatorAction;
	outcome: "mined" | "submitted";
}

/**
 * Take an unclaimed link back: a cancel inside the refund window, a reclaim once it expired. The
 * escrow decides the branch from chain time; the row's window only says whether to try.
 */
export async function cancelPaylink(
	rt: Runtime,
	text: string,
	onStage: (stage: PaylinkStage) => void,
): Promise<CancelResult> {
	onStage("building");
	const { params } = await linkFor(rt, text);
	if (isEmailLink(params))
		fail("this is an email-locked link; the CLI handles direct links only");
	const { unlocked, account } = await rt.account();
	const [row, chainNow] = await Promise.all([
		creatorRowFor(rt, params),
		latestChainSeconds(rt),
	]);
	if (!row)
		fail(
			"this account did not create that link",
			"only the creator can cancel it",
		);
	const status = paylinkStatusFor(row, chainNow);
	const action = creatorAction(row, chainNow, status);
	if (!action) {
		if (status === "claimed" || status === "refunded")
			fail(`this link was already ${status}`);
		if (
			!refundable(row, fundingStatus(row), chainNow) &&
			status === "awaitingClaim"
		)
			fail(
				"the refund window has closed; only the recipient can move the funds until the link expires",
			);
		fail("the refund window has closed", "try again once the link expires");
	}
	const svc = await paylinkService(rt);
	const sponsor = await sponsorOrFail(rt, unlocked.file.identity?.tag);
	const operationId = nextOperationId("paylink-refund");
	const human = row.token?.amount;
	await beginPayout(
		rt,
		"paylink-refund",
		operationId,
		params,
		human === undefined ? undefined : { atomic: row.amountAtomic, human },
	);
	const { operations, paylinks } = stores(rt.storage);
	// The link learns of the refund at submit, in the operation's write: after a restart the spent
	// note would otherwise read as a recipient's claim.
	const submission = trackSubmission(async (txHash) => {
		await rt.storage.db().write(async (w) => {
			await operations.apply(operationId, { type: "sent", txHash }, w);
			await paylinks.apply(
				row.id,
				{ type: "refundSubmitted", refundTxHash: txHash, refundKind: action },
				w,
			);
		});
	});
	try {
		onStage("proving");
		await operations.apply(operationId, { type: "proving", at: Date.now() });
		const txHash = await svc.refundSponsoredPaylink(params, sponsor, {
			operationId,
			onTxHash: submission.onTxHash,
		});
		if (sponsor.subscribe) noteSubscribed(account, sponsor);
		onStage("submitting");
		await settle(rt, operationId, txHash);
		await paylinks
			.apply(row.id, {
				type: "refunded",
				refundTxHash: txHash,
				refundKind: action,
			})
			.catch(() => {});
		return { txHash, kind: action, outcome: "mined" };
	} catch (err) {
		const failure = await operationFailure(rt, operationId, submission);
		if (failure)
			return { txHash: failure.inFlight, kind: action, outcome: "submitted" };
		throw err;
	} finally {
		await submission.stop();
	}
}
