import { Command } from "commander";
import type { Address, Hex } from "viem";
import {
	composeWireNameHash,
	isTerminalRegistrationPhase,
	normalizeTag,
	type PendingRegistrationRecord,
	type RegistrationBroadcastPayload,
	resumeOxideRegistration,
} from "../frontCore.ts";
import { setLoggingEnabled } from "../logging.ts";
import { amount, fail, note, print, shorten, time } from "../output.ts";
import { type Runtime, storagePath } from "../runtime/boot.ts";
import { Records } from "../runtime/records.ts";
import {
	broadcastOwed,
	fundRegistration,
	L1_PRIVATE_KEY_ENV,
	latestRegistration,
	loadRegistrationTerms,
	observeDeposits,
	predictedL1Account,
	quoteForRecord,
	type RegistrationContext,
	type RegistrationKeys,
	type RegistrationPublisher,
	readRegistrationProgress,
	registrationContext,
	registrationKeysOf,
	registrationPublisher,
	rememberRegistered,
	resumeDeps,
	startRegistration,
	type WaitOutcome,
	waitForRegistration,
} from "../runtime/registration.ts";
import {
	fundedInFeeUnits,
	fundingSummary,
	renderDeposit,
	renderStatus,
} from "../runtime/registrationQuote.ts";
import { withRuntime } from "./shared.ts";

interface RegisterOpts {
	fund?: boolean;
	wait?: boolean;
	idempotencyKey?: string;
	timeout: string;
	full?: boolean;
}

/** What a completed `register` leaves in the records store: enough to find the record again. */
interface RegisterResult {
	tag: string;
	account: string;
	/** Empty when the name was already this account's and no deposit address was needed. */
	sipaAddress: string;
}

const stage = (label: string) => note(`${time(Date.now())}  ${label}`);

const STAGE_LABELS = {
	claim: "asking the account service to sign the claim",
	derive: "deriving the deposit address",
	broadcast: "publishing the address to relayers (this proves a transaction)",
} as const;

/** A deadline the claim server gave in seconds, as the renderers take it. */
const inMs = (seconds: number | undefined): number | undefined =>
	seconds === undefined ? undefined : seconds * 1000;

type Ensured =
	| { kind: "registered"; account: string }
	| {
			kind: "pending";
			record: PendingRegistrationRecord;
			resumed: boolean;
			replayed: boolean;
			/** The broadcast a session started here signed; the caller publishes it after printing. */
			payload?: RegistrationBroadcastPayload;
	  };

/**
 * A live record for another tag is replaced only while nothing reached its address and its
 * broadcast never spent the account's one-shot rail; past either, a new address could not register
 * without a manual sweep.
 */
async function requireReplaceable(
	rt: Runtime,
	ctx: RegistrationContext,
	live: PendingRegistrationRecord,
): Promise<void> {
	const held = await readRegistrationProgress(rt, ctx, live);
	if (live.fundedAt !== undefined || held.balances.some((b) => b.balance > 0n))
		fail(
			`@${live.tag} is still registering and its deposit address holds funds`,
			"wait for it with `zkmoney register status`, or finish it in the web wallet first",
		);
	if (live.broadcast || live.replaced?.broadcastSpent)
		fail(
			`@${live.tag} is still registering and the account's one-shot broadcast already went to its address`,
			`fund that address instead: zkmoney register ${live.tag}`,
		);
}

function takenLine(tag: string, reason: string): string {
	if (reason === "blocked")
		return `@${tag} is blocked and cannot be registered`;
	if (reason === "reserved")
		return `@${tag} is reserved by someone else's live claim`;
	return `@${tag} is already registered to another account`;
}

/** The record for `tag`: resumed when one is live, else started. */
async function ensureRegistration(
	rt: Runtime,
	ctx: RegistrationContext,
	keys: RegistrationKeys,
	tag: string,
	idempotencyKey: string | undefined,
): Promise<Ensured> {
	const account = await predictedL1Account(ctx, keys);
	const nameHash = composeWireNameHash(tag, ctx.env.ensDomain);
	const prior = await ctx.pending.get(account);
	const live =
		prior && !isTerminalRegistrationPhase(prior.phase) ? prior : undefined;
	if (live?.nameHash.toLowerCase() === nameHash.toLowerCase())
		return { kind: "pending", record: live, resumed: true, replayed: false };
	if (live) {
		await requireReplaceable(rt, ctx, live);
		note(`replacing the unfunded registration of @${live.tag}`);
	}
	let payload: RegistrationBroadcastPayload | undefined;
	const { result, replayed } = await new Records(
		rt.storage,
	).once<RegisterResult>(
		"register",
		idempotencyKey,
		{ tag, l2Address: keys.account.getAddress().toString() },
		async () => {
			const { result } = await startRegistration(rt, ctx, keys, tag, {
				replaced: live,
				onStage: (s) => stage(STAGE_LABELS[s]),
			});
			if (result.status === "taken")
				fail(takenLine(tag, result.reason), "pick another tag");
			if (result.status === "already_registered")
				fail(
					result.name
						? `this account already holds ${result.name}`
						: "this account already holds a name this wallet cannot map",
					"run `zkmoney account sync`",
				);
			if (result.status === "registered")
				return { tag, account: result.oxideAccount, sipaAddress: "" };
			if (result.broadcastOwed) payload = result.payload;
			return {
				tag,
				account: result.oxideAccount,
				sipaAddress: result.sipaAddress,
			};
		},
	);
	if (!result.sipaAddress)
		return { kind: "registered", account: result.account };
	const record = await ctx.pending.get(result.account);
	if (!record)
		fail(
			`the record for @${tag} is missing from ${storagePath(rt.config)}`,
			`run \`zkmoney register ${tag}\` again without the idempotency key`,
		);
	return { kind: "pending", record, resumed: false, replayed, payload };
}

async function printDeposit(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	full: boolean | undefined,
): Promise<void> {
	const terms = await loadRegistrationTerms(rt, record.account, record.tag);
	print(
		renderDeposit({
			tag: record.tag,
			ensDomain: ctx.env.ensDomain,
			sipaAddress: record.sipaAddress,
			chainName: rt.l1Chain.name,
			l1Account: record.account,
			feeToken: ctx.feeToken,
			fundingTokens: ctx.fundingTokens,
			quote: quoteForRecord(ctx, record, terms),
			holdDeadline: inMs(terms?.holdDeadline),
			claimDeadline: inMs(terms?.claimDeadline || undefined),
			broadcast: record.broadcast,
			full,
		}),
	);
}

async function printStatus(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	full: boolean | undefined,
): Promise<void> {
	const progress = await readRegistrationProgress(rt, ctx, record);
	print(
		renderStatus({
			tag: record.tag,
			phase: record.phase,
			sipaAddress: record.sipaAddress,
			l1Account: record.account,
			feeToken: ctx.feeToken,
			balances: progress.balances,
			floor: progress.floor,
			swept: progress.swept,
			broadcast: record.broadcast,
			holdDeadline: inMs(progress.terms?.holdDeadline),
			registered: progress.registered,
			full,
		}),
	);
}

async function fund(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	full: boolean | undefined,
): Promise<void> {
	const key = process.env[L1_PRIVATE_KEY_ENV];
	if (!key) {
		print(
			`\n--fund needs ${L1_PRIVATE_KEY_ENV}, the hex private key of an L1 account holding ${ctx.feeToken.symbol}. Without it, send the amount above from any Ethereum wallet.`,
		);
		return;
	}
	const progress = await readRegistrationProgress(rt, ctx, record);
	const held = fundedInFeeUnits(ctx.feeToken, progress.balances);
	if (progress.floor !== undefined && held >= progress.floor) {
		print(
			`\nThe deposit address already holds ${fundingSummary(progress.balances)}; nothing sent.`,
		);
		return;
	}
	const { total } = quoteForRecord(ctx, record, progress.terms);
	const { hash, from } = await fundRegistration(
		rt,
		ctx,
		record.sipaAddress as Address,
		total,
		key as Hex,
	);
	print(
		`\n${time(Date.now())}  sent ${amount(
			total,
			ctx.feeToken.decimals,
			ctx.feeToken.symbol,
		)} from ${shorten(from, full)}  ${hash}`,
	);
	const receipt = await rt.l1.waitForTransactionReceipt({ hash });
	if (receipt.status !== "success")
		fail(`the funding transfer reverted in block ${receipt.blockNumber}`);
	print(`${time(Date.now())}  mined in block ${receipt.blockNumber}`);
}

/** One attempt at the broadcast the record still owes, then the record as that left it. */
async function publishOwed(
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	publish: RegistrationPublisher,
): Promise<PendingRegistrationRecord> {
	if (broadcastOwed(record)) {
		stage(STAGE_LABELS.broadcast);
		stage(
			(await publish(record))
				? "relayers notified"
				: "not published yet; the address stays valid and --wait keeps trying",
		);
	}
	return (await ctx.pending.get(record.account)) ?? record;
}

/** Why a wait ended without the name, and what to do next. */
function waitFailure(
	outcome: Exclude<WaitOutcome, "confirmed">,
	tag: string,
	timeout: string,
): [message: string, hint: string] {
	switch (outcome) {
		case "taken":
			return [
				`@${tag} went to another account before the deposit was swept`,
				"pick another tag",
			];
		case "failed":
			return [
				"the registration cannot go on from this record",
				`run \`zkmoney register status\`, then \`zkmoney register ${tag}\` again`,
			];
		case "needs_recovery":
			return [
				"the account holds a name this wallet cannot map",
				"run `zkmoney account sync`",
			];
		case "timeout":
			return [
				`nothing registered within ${timeout} minutes`,
				"the address stays valid; `zkmoney register status` shows progress",
			];
	}
}

async function waitForName(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	publish: RegistrationPublisher,
	opts: RegisterOpts,
): Promise<void> {
	print(
		`\n${time(Date.now())}  waiting for the deposit and the sweep, Ctrl-C to stop`,
	);
	const outcome = await waitForRegistration(rt, ctx, record, {
		timeoutMs: Math.max(1, Number(opts.timeout) || 60) * 60_000,
		intervalMs: 10_000,
		onLine: (line) => print(`${time(Date.now())}  ${line}`),
		publish,
	});
	if (outcome !== "confirmed")
		fail(...waitFailure(outcome, record.tag, opts.timeout));
	const final = (await ctx.pending.get(record.account)) ?? record;
	await rememberRegistered(rt, ctx, final);
	print(
		`${time(Date.now())}  @${record.tag} is registered to ${shorten(final.account, opts.full)}`,
	);
}

async function register(
	rawTag: string,
	opts: RegisterOpts,
	cmd: Command,
): Promise<void> {
	setLoggingEnabled(Boolean(process.env.ZKMONEY_DEBUG));
	const tag = normalizeTag(rawTag);
	if (!tag)
		fail(
			`"${rawTag}" is not a tag the wallet can register`,
			"letters, digits and hyphens, with no hyphen at either end",
		);
	await withRuntime(cmd, async (rt) => {
		const keys = await registrationKeysOf(rt);
		const ctx = await registrationContext(rt);
		const ensured = await ensureRegistration(
			rt,
			ctx,
			keys,
			tag,
			opts.idempotencyKey,
		);
		if (ensured.kind === "registered") {
			await rememberRegistered(rt, ctx, {
				account: ensured.account,
				tag,
				l2Address: keys.account.getAddress().toString() as Hex,
			});
			print(
				`@${tag} is already registered to ${shorten(ensured.account, opts.full)}.`,
			);
			return;
		}
		if (isTerminalRegistrationPhase(ensured.record.phase)) {
			if (ensured.record.phase === "confirmed")
				await rememberRegistered(rt, ctx, ensured.record);
			await printStatus(rt, ctx, ensured.record, opts.full);
			return;
		}
		if (ensured.resumed) note(`@${tag} is already registering; resuming it`);
		if (ensured.replayed)
			note(
				`idempotency key "${opts.idempotencyKey}" was used before; this is that registration`,
			);
		await printDeposit(rt, ctx, ensured.record, opts.full);
		const publish = registrationPublisher(rt, ctx, keys, ensured.payload);
		const record = await publishOwed(ctx, ensured.record, publish);
		if (opts.fund) await fund(rt, ctx, record, opts.full);
		if (opts.wait) await waitForName(rt, ctx, record, publish, opts);
	});
}

/**
 * The record after one look at the chain. It observes only: the registry read closes a swept
 * record, and nothing is signed.
 */
async function observed(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
): Promise<PendingRegistrationRecord> {
	await observeDeposits(rt);
	const { outcome } = await resumeOxideRegistration(await resumeDeps(rt, ctx), {
		expectedRecord: { account: record.account, nameHash: record.nameHash },
	});
	const current = (await ctx.pending.get(record.account)) ?? record;
	if (outcome === "confirmed") await rememberRegistered(rt, ctx, current);
	return current;
}

async function status(opts: { full?: boolean }, cmd: Command): Promise<void> {
	setLoggingEnabled(Boolean(process.env.ZKMONEY_DEBUG));
	await withRuntime(cmd, async (rt) => {
		const ctx = await registrationContext(rt);
		const latest = await latestRegistration(ctx);
		if (!latest) return print("No registration in progress.");
		const record = isTerminalRegistrationPhase(latest.phase)
			? latest
			: await observed(rt, ctx, latest);
		await printStatus(rt, ctx, record, opts.full);
		if (!isTerminalRegistrationPhase(record.phase))
			print(`\n\`zkmoney register ${record.tag} --wait\` waits for it.`);
	});
}

export function registerCommand(): Command {
	const cmd = new Command("register")
		.description(
			"claim a tag: sign the claim, get the deposit address, fund it, wait for the name",
		)
		.argument("<tag>", "the tag to register, with or without @")
		.option(
			"--fund",
			`send the deposit from the L1 key in ${L1_PRIVATE_KEY_ENV}`,
		)
		.option("--wait", "keep polling until the name is registered")
		.option(
			"--idempotency-key <key>",
			"a key that returns this registration on a retry",
		)
		.option(
			"--timeout <minutes>",
			"how long --wait polls before giving up",
			"60",
		)
		.option("--full", "print full addresses")
		.action(register);

	cmd
		.command("status")
		.description(
			"the pending registration: phase, deposit address, what arrived, registry state",
		)
		.option("--full", "print full addresses")
		.action(status);

	return cmd;
}
