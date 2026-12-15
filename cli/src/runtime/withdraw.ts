/**
 * The L2->L1 exit: a ClaimFPC-sponsored burn to an Ethereum address, direct in DAI or through
 * oxide's SwapEscrow for USDC, USDT and ETH. The burn is all this process sends; oxide's relayer
 * finalizes it on L1, and the tracking service walks the record through its phases from chain
 * reads, on this run or a later one. With screening configured, the recipient is screened first, as
 * the relayer screens it again at batching time: a blocked address there is a burn that never releases.
 */
import { EthAddress } from "@aztec-labs/aztec.js/addresses";
import { Fr } from "@aztec-labs/aztec.js/fields";
import {
	DEFAULT_DECIMALS,
	WITHDRAW_RELAYER_TIP,
} from "@obsidion/core/constants";
import type { OxideEnvTuple } from "@obsidion/core/types";
import {
	assertExecutorServesPortal,
	L1SwapEscrowReader,
	L1WithdrawalFinalizationReader,
	nextOperationId,
	planSwapOnWithdraw,
	readWithdrawalExecutor,
	type SwapOnWithdrawOutput,
	type SwapOnWithdrawPlan,
	SwapOnWithdrawSimulator,
	SwapTipExceedsInputError,
	type WithdrawalExecutor,
	type WithdrawalOptions,
} from "@obsidion/sdk";
import { WITHDRAWAL_PHASE_COPY } from "@obsidion/wallet-features/withdraw/withdrawalPhase";
import {
	type Address,
	formatUnits,
	getAddress,
	type Hex,
	isAddress,
} from "viem";
import {
	type AddressScreener,
	type Contact,
	createOxideL1Reader,
	deriveBootstrapKey,
	deriveSwapEscrowRecoverySalt,
	isWithdrawalDelayed,
	newWithdrawalLocalId,
	type PredicateScreeningConfig,
	PredicateScreeningService,
	passThroughScreener,
	resolveOxideAccountFactory,
	resolveWithdrawalWiring,
	swapWithdrawalAmounts,
	toFailure,
	WITHDRAWAL_TERMINAL_PHASES,
	type WithdrawalDeployment,
	type WithdrawalRecord,
	type WithdrawalWiring,
	withdrawalAmounts,
	withdrawalRecipients,
	withdrawalStepper,
} from "../frontCore.ts";
import {
	errorMessage,
	fail,
	amount as formatAmount,
	note,
	shorten,
	when,
} from "../output.ts";
import type { Runtime } from "./boot.ts";
import { type FasterProof, quoteFasterProof } from "./fasterProof.ts";
import { Records } from "./records.ts";
import {
	type ParsedAmount,
	parseSendAmount,
	refuseInterrupted,
	requireBalance,
	sponsorOrFail,
} from "./send.ts";
import { keysOf, noteSubscribed } from "./sponsor.ts";
import { stores } from "./stores.ts";
import { trackSubmission } from "./submission.ts";
import { networkIdOf } from "./sync.ts";

export const WITHDRAWAL_KIND = "withdrawal";

export const WITHDRAW_ASSETS = ["DAI", "USDC", "USDT", "ETH"] as const;
export type WithdrawAsset = (typeof WITHDRAW_ASSETS)[number];

export type WithdrawStage = "building" | "proving" | "submitting";

export function parseWithdrawAsset(text: string): WithdrawAsset {
	const asset = text.trim().toUpperCase();
	if (!(WITHDRAW_ASSETS as readonly string[]).includes(asset))
		fail(
			`"${text}" is not a withdrawal asset`,
			`one of: ${WITHDRAW_ASSETS.join(", ")}`,
		);
	return asset as WithdrawAsset;
}

/**
 * Predicate screening from the environment: armed when the policy is set, off when none of it is.
 * A partial setup is refused, as a mistake rather than a choice.
 */
export function predicateConfigFromEnv(
	env: Record<string, string | undefined>,
): PredicateScreeningConfig | undefined {
	const verificationHash = env.ZKMONEY_PREDICATE_VERIFICATION_HASH;
	const chain = env.ZKMONEY_PREDICATE_CHAIN;
	const apiKey = env.ZKMONEY_PREDICATE_API_KEY;
	const missing = [
		!verificationHash && "ZKMONEY_PREDICATE_VERIFICATION_HASH",
		!chain && "ZKMONEY_PREDICATE_CHAIN",
		!apiKey && "ZKMONEY_PREDICATE_API_KEY",
	].filter((m): m is string => !!m);
	if (missing.length === 3) return undefined;
	if (!verificationHash || !chain || !apiKey)
		fail(`screening is half configured: ${missing.join(", ")} missing`);
	return {
		verificationHash,
		chain,
		apiKey,
		...(env.ZKMONEY_PREDICATE_BASE_URL
			? { baseUrl: env.ZKMONEY_PREDICATE_BASE_URL }
			: {}),
	};
}

export function screenerFor(rt: Runtime): AddressScreener {
	const config = predicateConfigFromEnv(process.env);
	if (config) return new PredicateScreeningService(config);
	if (rt.network === "mainnet")
		note(
			"note: no ZKMONEY_PREDICATE_* is set, so the recipient is not screened before the burn",
		);
	return passThroughScreener;
}

/**
 * Refuses a recipient the screener blocks. A screener that cannot answer blocks too; `hint` says
 * what to do about that.
 */
export async function screenRecipient(
	rt: Runtime,
	recipient: Address,
	hint: string,
): Promise<void> {
	const verdict = await screenerFor(rt)
		.screen(recipient)
		.catch((err: unknown) =>
			fail(`the recipient could not be screened: ${errorMessage(err)}`, hint),
		);
	if (!verdict.compliant)
		fail(verdict.reason?.message ?? "this address cannot receive withdrawals");
}

/** The oxide-rails coordinates a burn settles against; a manifest without them has no exit. */
export function withdrawalWiring(rt: Runtime): WithdrawalWiring {
	const wiring = resolveWithdrawalWiring(rt.tuple);
	if (!wiring) fail("this deployment's manifest carries no withdrawal rails");
	return wiring;
}

export function currentDeployment(rt: Runtime): WithdrawalDeployment {
	return { portal: withdrawalWiring(rt).portal, l2Token: rt.tuple.l2Token };
}

export const tuplePortal = (
	tuple: OxideEnvTuple,
	field: keyof OxideEnvTuple,
): Address => {
	const value = tuple[field];
	if (typeof value !== "string" || !value)
		fail(`oxide manifest lacks ${field}`);
	return value as Address;
};

const executors = new Map<string, Promise<WithdrawalExecutor>>();

/** The executor a burn pays, checked to serve the portal: immutables, read once per executor. */
export function withdrawalExecutor(
	rt: Pick<Runtime, "tuple" | "l1">,
): Promise<WithdrawalExecutor> {
	const address = tuplePortal(rt.tuple, "plainWithdrawalExecutor");
	const key = address.toLowerCase();
	let executor = executors.get(key);
	if (!executor) {
		executor = readWithdrawalExecutor(rt.l1, address, "plain").then((read) => {
			assertExecutorServesPortal(read, tuplePortal(rt.tuple, "portal"));
			return read;
		});
		executors.set(key, executor);
		executor.catch(() => executors.delete(key));
	}
	return executor;
}

/** What the executor takes from each withdrawal, before the relayer tip. */
export const withdrawalFee = async (
	rt: Pick<Runtime, "tuple" | "l1">,
): Promise<bigint> => (await withdrawalExecutor(rt)).fee;

/** The chain watcher over the store: each `syncOnce` steps every record past submit. */
export interface WithdrawalTracker {
	syncOnce(): Promise<void>;
}

const trackers = new WeakMap<Runtime, Promise<WithdrawalTracker>>();

export function withdrawalTracker(rt: Runtime): Promise<WithdrawalTracker> {
	let tracker = trackers.get(rt);
	if (!tracker) {
		tracker = (async () => {
			const wiring = withdrawalWiring(rt);
			const client = rt.l1 as never;
			const readerFor = (d: { portal: Hex }) =>
				new L1WithdrawalFinalizationReader(client, { portal: d.portal });
			const { withdrawals, operations } = stores(rt.storage);
			await withdrawals.ready;
			const pass = withdrawalStepper(
				withdrawals,
				{
					node: rt.node,
					live: operations.live,
					finalizationReader: readerFor(wiring),
					deployment: { portal: wiring.portal, l2Token: wiring.l2Token },
					readerForDeployment: readerFor,
					swapEscrowReader: new L1SwapEscrowReader(client, {
						dai: tuplePortal(rt.tuple, "token"),
					}),
				},
				() => Date.now(),
			);
			return { syncOnce: pass };
		})();
		trackers.set(rt, tracker);
		tracker.catch(() => trackers.delete(rt));
	}
	return tracker;
}

export interface WithdrawRecipient {
	address: Address;
	/** The saved contact's name, when it was named by one. */
	alias?: string;
}

const isL1Contact = (c: Contact) =>
	c.addressKind === "ethereum-l1" && !c.l1Wallet?.deletedAt;

/** The saved Ethereum contact `to` names. */
export function matchL1Contact(
	contacts: readonly Contact[],
	to: string,
): Contact | undefined {
	const needle = to.trim().toLowerCase();
	return contacts.find(
		(c) => isL1Contact(c) && c.name.toLowerCase() === needle,
	);
}

export async function resolveWithdrawRecipient(
	rt: Runtime,
	to: string,
): Promise<WithdrawRecipient> {
	const text = to.trim();
	if (isAddress(text)) return { address: getAddress(text) };
	const contact = matchL1Contact(await stores(rt.storage).contacts.all(), text);
	if (!contact)
		fail(
			`"${to}" is not an Ethereum address or a saved Ethereum contact`,
			"save one with `zkmoney contacts add <name> --eth <address>`",
		);
	return { address: getAddress(contact.address), alias: contact.name };
}

export interface WithdrawalFee {
	withdrawalRelayerTip: bigint;
	/** What the withdrawal executor takes. */
	withdrawalFee: bigint;
	/** Zero on the direct route. */
	swapRelayerTip: bigint;
	/** Every deduction summed: what an amount has to clear to leave anything behind. */
	floorAtomic: bigint;
}

export interface SwapCommit {
	relayerTip: bigint;
	amountOut: bigint;
	decimals: number;
}

export interface WithdrawalQuote {
	asset: WithdrawAsset;
	fee: WithdrawalFee;
	/** The swap output for the exact amount, and the tip the escrow commits to. Absent on the direct route. */
	swap?: SwapCommit;
}

/**
 * What a route costs. The direct route is the tip plus the executor's fee; a swap route also
 * simulates the relayer's run and prices its tip off that, so the quote is the one the escrow
 * commits to. A prover tip comes out of the burn before the swap sees it.
 */
export async function quoteWithdrawal(
	rt: Runtime,
	asset: WithdrawAsset,
	amountAtomic: bigint,
	recipient: Address,
	proverTip = 0n,
): Promise<WithdrawalQuote> {
	const executorFee = await withdrawalFee(rt);
	if (asset === "DAI") {
		return {
			asset,
			fee: {
				withdrawalRelayerTip: WITHDRAW_RELAYER_TIP,
				withdrawalFee: executorFee,
				swapRelayerTip: 0n,
				floorAtomic: WITHDRAW_RELAYER_TIP + executorFee,
			},
		};
	}
	if (!rt.tuple.swapEscrowFactoryV2)
		fail(
			`${asset} withdrawals are not available on ${rt.network}`,
			"withdraw DAI instead",
		);
	if (amountAtomic <= WITHDRAW_RELAYER_TIP + executorFee + proverTip)
		fail(
			`the amount does not cover the withdrawal fee of ${formatAmount(
				WITHDRAW_RELAYER_TIP + executorFee + proverTip,
				DEFAULT_DECIMALS,
				"DAI",
			)}`,
		);
	const simulator = new SwapOnWithdrawSimulator(rt.l1 as never, {
		swapEscrowFactoryV2: tuplePortal(rt.tuple, "swapEscrowFactoryV2"),
		operationExecutor: tuplePortal(rt.tuple, "operationExecutor"),
		token: tuplePortal(rt.tuple, "token"),
	});
	const fee = (tip: bigint): WithdrawalFee => ({
		withdrawalRelayerTip: WITHDRAW_RELAYER_TIP,
		withdrawalFee: executorFee,
		swapRelayerTip: tip,
		floorAtomic: WITHDRAW_RELAYER_TIP + executorFee + tip,
	});
	try {
		const simulation = await simulator.simulate({
			output: asset,
			amount: amountAtomic,
			deductions: {
				withdrawalRelayerTip: WITHDRAW_RELAYER_TIP,
				proverTip,
				withdrawalFee: executorFee,
			},
			recipient,
		});
		return {
			asset,
			fee: fee(simulation.relayerTip),
			swap: {
				relayerTip: simulation.relayerTip,
				amountOut: simulation.amountOut,
				decimals: simulation.decimals,
			},
		};
	} catch (err) {
		if (err instanceof SwapTipExceedsInputError)
			return { asset, fee: fee(err.tip.relayerTip) };
		throw err;
	}
}

/** The swap leg, planned before the record exists so a bad manifest aborts with nothing persisted. */
export interface SwapLeg {
	output: SwapOnWithdrawOutput;
	plan: SwapOnWithdrawPlan;
	factory: Address;
}

export async function planSwapLeg(
	rt: Runtime,
	quote: WithdrawalQuote,
	recipient: Address,
	amountAtomic: bigint,
	proverTip: bigint,
): Promise<SwapLeg | undefined> {
	if (quote.asset === "DAI") return undefined;
	if (!quote.swap) fail("the swap could not be priced", "withdraw DAI instead");
	tuplePortal(rt.tuple, "l2Broadcaster");
	const factory = tuplePortal(rt.tuple, "swapEscrowFactoryV2");
	const keys = await keysOf(rt);
	const account = await createOxideL1Reader(rt.l1).predictAccountAddress(
		resolveOxideAccountFactory({ tuple: rt.tuple }),
		deriveBootstrapKey(keys.secretKey).address,
	);
	const nonce = Fr.random().toString() as Hex;
	const plan = planSwapOnWithdraw({
		swapEscrowFactoryV2: factory,
		output: quote.asset,
		l1Recipient: recipient,
		amount: amountAtomic,
		withdrawalRelayerTip: WITHDRAW_RELAYER_TIP,
		proverTip,
		withdrawalFee: await withdrawalFee(rt),
		relayerTip: quote.swap.relayerTip,
		recovery: {
			account: account as Address,
			salt: deriveSwapEscrowRecoverySalt(keys.secretKey, nonce),
		},
		nonce,
	});
	return { output: quote.asset, plan, factory };
}

/** How a burn settles: the deployment, the L1 client the sdk reads the executor's fee with, and the swap leg. */
export function withdrawalOptions(
	rt: Runtime,
	swap?: SwapLeg,
): WithdrawalOptions {
	return { tuple: rt.tuple, l1: rt.l1, ...(swap ? { swap: swap.plan } : {}) };
}

function swapRecordFields(
	swap: SwapLeg | undefined,
	quote?: SwapCommit,
): Partial<WithdrawalRecord> {
	if (!swap) return {};
	return {
		swapOutput: swap.output,
		swapEscrow: swap.plan.escrow,
		swapEscrowFactory: swap.factory,
		swapEscrowLayout: "v2",
		swapRecoveryCommitment: swap.plan.escrowArgs.recoveryCommitment,
		swapNonce: swap.plan.escrowArgs.nonce,
		swapRelayerTip: swap.plan.escrowArgs.relayerTip.toString(),
		swapEstimatedOut: quote?.amountOut.toString(),
		swapOutputDecimals: quote?.decimals,
	};
}

export interface BurnResult {
	txHash: string;
	blockNumber: number;
}

/**
 * One burn: seed the record, stamp its hash at submit, run the burn, mark it mined and arm the
 * watcher. A burn that may still land is returned unmined for the tracker; one that never went out
 * fails its record and rethrows.
 */
export async function runBurn(
	rt: Runtime,
	input: {
		operationId: string;
		record: Omit<WithdrawalRecord, "localId" | "operationId">;
		/** `onTxHash` goes to the send: it stamps the hash on the record at the submit boundary. */
		burn: (
			record: WithdrawalRecord,
			onTxHash: (txHash: string) => Promise<void>,
		) => Promise<BurnResult>;
	},
): Promise<{ record: WithdrawalRecord; mined: boolean }> {
	const { withdrawals: store } = stores(rt.storage);
	await store.ready;
	const localId = newWithdrawalLocalId(Date.now());
	const record = await store.create({
		...input.record,
		localId,
		operationId: input.operationId,
		networkId: networkIdOf(rt),
	});
	const submission = trackSubmission(async (txHash) => {
		await store.apply(localId, {
			type: "patch",
			fields: { phase: "submitting", l2TxHash: txHash as Hex },
		});
	});
	let result: BurnResult;
	try {
		result = await input.burn(record, submission.onTxHash);
	} catch (err) {
		if (await submission.survived(rt.node)) {
			const pending = await store.get(localId);
			if (pending) return { record: pending, mined: false };
		}
		await store
			.apply(localId, {
				type: "patch",
				fields: { phase: "failed", failure: toFailure(err) },
			})
			.catch(() => {});
		throw err;
	} finally {
		await submission.stop();
	}
	const mined = await store
		.apply(localId, {
			type: "mined",
			l2TxHash: result.txHash,
			blockNumber: result.blockNumber,
		})
		.catch(() => undefined);
	// Mined but not recorded as such: the tracker picks it up from the stamped hash.
	return { record: mined ?? (await store.get(localId)) ?? record, mined: true };
}

export interface WithdrawInput {
	amount: string;
	to: string;
	asset?: string;
	key?: string;
	/** Pay a DAI prover tip for an early proof. */
	faster?: boolean;
}

export interface WithdrawalHandle {
	localId: string;
	operationId: string;
	l2TxHash?: string;
	/** `submitted`: the burn went out but its receipt was not seen; the tracker settles it. */
	outcome: "mined" | "submitted";
}

export const newWithdrawalId = () =>
	`wd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** A withdrawal that is screened, quoted and covered by the balance. */
interface WithdrawalPlan {
	recipient: WithdrawRecipient;
	amount: ParsedAmount;
	quote: WithdrawalQuote;
	proverTip: bigint;
}

/** The burn of a planned withdrawal, its record seeded with what the plan quoted. */
async function burnWithdrawal(
	rt: Runtime,
	plan: WithdrawalPlan,
	onStage: (stage: WithdrawStage) => void,
): Promise<WithdrawalHandle> {
	const { recipient, amount, quote, proverTip } = plan;
	const tokenService = await rt.signingTokenService();
	const token = await tokenService.fetchTokenInformation();
	const { unlocked, account } = await rt.account();
	const sponsor = await sponsorOrFail(rt, unlocked.file.identity?.tag);
	const swap = await planSwapLeg(
		rt,
		quote,
		recipient.address,
		amount.atomic,
		proverTip,
	);
	const swapFields = swapRecordFields(swap, quote.swap);
	const exit = {
		l1Recipient: EthAddress.fromString(
			withdrawalRecipients({ recipient: recipient.address, ...swapFields })
				.release,
		),
		withdrawal: withdrawalOptions(rt, swap),
	};
	const operationId = nextOperationId("withdraw");
	const { record, mined } = await runBurn(rt, {
		operationId,
		record: {
			recipient: recipient.address,
			recipientProvenance: "saved-recipient",
			recipientAlias: recipient.alias,
			amount: formatUnits(amount.atomic, token.decimals),
			rawAmount: amount.atomic.toString(),
			relayerTip: WITHDRAW_RELAYER_TIP.toString(),
			proverTip: proverTip.toString(),
			withdrawalFee: quote.fee.withdrawalFee.toString(),
			tokenSymbol: token.symbol,
			tokenDecimals: token.decimals,
			phase: "submitting",
			startTime: Date.now(),
			deployment: currentDeployment(rt),
			...swapFields,
		},
		burn: (_record, onTxHash) => {
			onStage("proving");
			return tokenService.exitToL1PrivateSponsored(
				exit.l1Recipient,
				amount.atomic.toString(),
				sponsor,
				{
					operationId,
					userAccount: account,
					useRawAmount: true,
					proverTip,
					withdrawal: exit.withdrawal,
					onTxHash,
				},
			);
		},
	});
	if (mined && sponsor.subscribe) noteSubscribed(account, sponsor);
	onStage("submitting");
	return {
		localId: record.localId,
		operationId,
		l2TxHash: record.l2TxHash,
		outcome: mined ? "mined" : "submitted",
	};
}

export async function withdraw(
	rt: Runtime,
	input: WithdrawInput,
	onStage: (stage: WithdrawStage) => void,
): Promise<{
	id: string;
	handle: WithdrawalHandle;
	record: WithdrawalRecord;
	replayed: boolean;
	faster?: FasterProof;
}> {
	const id = input.key ?? newWithdrawalId();
	const records = new Records(rt.storage);
	await refuseInterrupted(
		records,
		WITHDRAWAL_KIND,
		id,
		"check `zkmoney withdrawals list` for the earlier burn, then use a new key",
	);
	onStage("building");
	const asset = parseWithdrawAsset(
		input.asset ?? rt.config.defaults.withdrawAsset,
	);
	const tokenService = await rt.tokenService();
	const token = await tokenService.fetchTokenInformation();
	const amount = parseSendAmount(input.amount, token.decimals);
	const recipient = await resolveWithdrawRecipient(rt, input.to);
	const { withdrawals: store } = stores(rt.storage);
	const args = {
		to: recipient.address,
		amount: amount.atomic.toString(),
		asset,
	};
	const known = await records.get<WithdrawalHandle>(WITHDRAWAL_KIND, id);
	if (known?.result) {
		const done = known.result;
		const replay = await records.once(
			WITHDRAWAL_KIND,
			id,
			args,
			async () => done,
		);
		const record = await store.get(done.localId);
		if (!record) fail(`withdrawal "${id}" has no record in the store`);
		return { id, handle: done, record, replayed: replay.replayed };
	}
	// Screened at the commit point, before any record exists.
	await screenRecipient(
		rt,
		recipient.address,
		"try again; a withdrawal to an unscreened address would burn and never release",
	);
	const faster = input.faster ? await quoteFasterProof(rt) : undefined;
	const proverTip = faster?.proverTip ?? 0n;
	const quote = await quoteWithdrawal(
		rt,
		asset,
		amount.atomic,
		recipient.address,
		proverTip,
	);
	if (amount.atomic <= quote.fee.floorAtomic + proverTip)
		fail(
			`the amount does not cover the fee of ${formatAmount(
				quote.fee.floorAtomic + proverTip,
				token.decimals,
				token.symbol,
			)}`,
		);
	requireBalance(await tokenService.getBalance(), amount.atomic, token);
	const handle = await records.once<WithdrawalHandle>(
		WITHDRAWAL_KIND,
		id,
		args,
		() => burnWithdrawal(rt, { recipient, amount, quote, proverTip }, onStage),
	);
	const record = await store.get(handle.result.localId);
	if (!record) fail("the withdrawal record vanished after the burn");
	return {
		id,
		handle: handle.result,
		record,
		replayed: handle.replayed,
		faster,
	};
}

/** A record by its idempotency key, its local id or its L2 tx hash. */
export async function findWithdrawal(
	rt: Pick<Runtime, "storage">,
	id: string,
): Promise<WithdrawalRecord | undefined> {
	const { withdrawals: store } = stores(rt.storage);
	const known = await new Records(rt.storage).get<WithdrawalHandle>(
		WITHDRAWAL_KIND,
		id,
	);
	if (known?.result) return store.get(known.result.localId);
	return store.get(id);
}

/** The idempotency key each withdrawal was made under, by its store id. */
export async function withdrawalKeys(
	rt: Pick<Runtime, "storage">,
): Promise<Map<string, string>> {
	const records = await new Records(rt.storage).list<WithdrawalHandle>(
		WITHDRAWAL_KIND,
	);
	return new Map(
		records.flatMap((r) =>
			r.result ? [[r.result.localId, r.key] as const] : [],
		),
	);
}

export const isTerminal = (record: WithdrawalRecord) =>
	WITHDRAWAL_TERMINAL_PHASES.has(record.phase);

export function phaseLabel(record: WithdrawalRecord, now = Date.now()): string {
	const copy = WITHDRAWAL_PHASE_COPY[record.phase];
	const status =
		record.phase === "submitting" && !record.l2TxHash
			? (copy.proving ?? copy.status)
			: copy.status;
	return isWithdrawalDelayed(record, now)
		? `${status} (taking longer than usual)`
		: status;
}

/** Decimal places that show a swap's output: a dollar token's cents, and ETH to its millionth. */
const outputPlaces = (asset: string) => (asset === "ETH" ? 6 : 2);

/** What reaches the recipient: the swap's output when the record swaps, else the amount less its fee. */
function received(record: WithdrawalRecord): string | undefined {
	const swap = swapWithdrawalAmounts(record);
	if (!swap || !record.swapOutput) {
		const amounts = withdrawalAmounts(record);
		return amounts.feeKnown
			? formatAmount(amounts.netAtomic, DEFAULT_DECIMALS, record.tokenSymbol)
			: undefined;
	}
	return swap.estimate
		? `about ${formatAmount(
				swap.estimate.outAtomic,
				swap.estimate.outDecimals,
				record.swapOutput,
				outputPlaces(record.swapOutput),
			)}`
		: `${record.swapOutput}, amount set by the swap`;
}

/** The lines `withdraw` and `withdrawals get` print for one record. */
export function withdrawalSummary(
	record: WithdrawalRecord,
	opts: { full?: boolean; now?: number } = {},
): [string, string | undefined][] {
	const amounts = withdrawalAmounts(record);
	const swap = swapWithdrawalAmounts(record);
	const symbol = record.tokenSymbol;
	const fee = swap ?? amounts;
	const to = record.recipientAlias
		? `${record.recipientAlias} (${shorten(record.recipient, opts.full)})`
		: shorten(record.recipient, opts.full);
	return [
		["Phase", `${record.phase}: ${phaseLabel(record, opts.now)}`],
		["Amount", formatAmount(amounts.grossAtomic, DEFAULT_DECIMALS, symbol)],
		[
			"Fee",
			fee.feeKnown
				? formatAmount(fee.feeAtomic, DEFAULT_DECIMALS, symbol)
				: undefined,
		],
		["Receives", received(record)],
		["To", to],
		[
			"Escrow",
			record.swapEscrow ? shorten(record.swapEscrow, opts.full) : undefined,
		],
		[
			"L2 tx",
			record.l2TxHash ? shorten(record.l2TxHash, opts.full) : undefined,
		],
		[
			"L1 tx",
			record.l1TxHash ? shorten(record.l1TxHash, opts.full) : undefined,
		],
		[
			"Swap tx",
			record.swapExecuteTxHash
				? shorten(record.swapExecuteTxHash, opts.full)
				: undefined,
		],
		[
			"Error",
			record.failure
				? (record.failure.detail ?? record.failure.code)
				: undefined,
		],
		["Started", when(record.startTime)],
		["Ended", record.endTime !== undefined ? when(record.endTime) : undefined],
	];
}

/**
 * Run `tick` every `intervalMs` until `done` holds, reporting each change of `key`. Ctrl-C stops the
 * wait and returns the last value; nothing is lost, as the next run picks up from the chain.
 */
export async function follow<T>(
	tick: () => Promise<T>,
	opts: {
		key: (value: T) => string;
		done: (value: T) => boolean;
		onChange: (value: T) => void;
		intervalMs: number;
	},
): Promise<T> {
	let stopped = false;
	let wake: (() => void) | undefined;
	const stop = () => {
		stopped = true;
		wake?.();
	};
	const sleep = (ms: number) =>
		new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				wake = undefined;
				resolve();
			}, ms);
			wake = () => {
				clearTimeout(timer);
				wake = undefined;
				resolve();
			};
		});
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	let last: string | undefined;
	try {
		for (;;) {
			const value = await tick();
			const key = opts.key(value);
			if (key !== last) {
				last = key;
				opts.onChange(value);
			}
			if (stopped || opts.done(value)) return value;
			await sleep(opts.intervalMs);
			if (stopped) return value;
		}
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

/** Follow a record until it settles, driving the tracker's ticks itself. */
export async function waitForWithdrawal(
	rt: Runtime,
	localId: string,
	onPhase: (record: WithdrawalRecord) => void,
	intervalMs = 20_000,
): Promise<WithdrawalRecord> {
	const { withdrawals: store } = stores(rt.storage);
	const tracker = await withdrawalTracker(rt);
	const first = await store.get(localId);
	if (!first) fail(`no withdrawal ${localId}`);
	let record: WithdrawalRecord = first;
	return follow(
		async () => {
			await tracker.syncOnce();
			record = (await store.get(localId)) ?? record;
			return record;
		},
		{
			key: (r) => `${r.phase}|${r.l1TxHash ?? ""}|${r.swapExecuteTxHash ?? ""}`,
			done: isTerminal,
			onChange: onPhase,
			intervalMs,
		},
	);
}
