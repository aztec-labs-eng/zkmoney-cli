/**
 * Registration by deposit from the terminal, on the machine the web wallet drives
 * (`startOxideRegistrationSession` / `resumeOxideRegistration`). The account service signs the
 * NameClaim, the machine derives the registration SIPA (the deposit address) and keeps a durable
 * record in the file store, this module publishes the SIPA to relayers on the one-shot
 * `registration-broadcast` rail, and a relayer's sweep of the deposit registers the name. What the
 * web session takes from the browser (passkey, storage, sponsor, L1 client) comes here from the
 * CLI runtime.
 */
import { NO_FROM } from "@aztec-labs/aztec.js/account";
import { Fr } from "@aztec-labs/aztec.js/fields";
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address";
import { createPace } from "@obsidion/core/cadence";
import { DEFAULT_CONTRACTS, registrationFloor } from "@obsidion/core/constants";
import { isAllZeroHex } from "@obsidion/core/oxide";
import type {
	NameClaimResponse,
	RegistrationSchedule,
} from "@obsidion/core/types";
import { encodeLegacyRegistrationProofs } from "@obsidion/l1-contracts/intent.js";
import {
	BroadcasterContract,
	buildClaimSponsorPayload,
	buildClaimSubscribePayload,
	buildSipaSweepBroadcasts,
	claimFpcSponsoredFee,
	encodeRegistrationProofs,
	ensureContractRegisteredInPXE,
	Network,
	noticeboardPostInteractions,
	OxideSipaIntent,
	OxideTokenContract,
	readNameClaimLog,
	sipaFactoryOf,
	type WebAuthnAlphaAuthProvider,
} from "@obsidion/sdk";
import {
	type Address,
	bytesToHex,
	createWalletClient,
	erc20Abi,
	type Hex,
	http,
	parseAbi,
	zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
	type AccountPasskey,
	AccountServiceClient,
	composeWireNameHash,
	createOxideL1Reader,
	createRegistrationDepositReader,
	createRegistrationSipaDeriver,
	createTurn,
	currentRegistration,
	deploymentSipaRoute,
	deriveBootstrapKey,
	isTerminalRegistrationPhase,
	latestRegistration as latestOf,
	loadRecords,
	makeRegistrationDepositSeeder,
	matchWireNameHash,
	memoryStore,
	type NameClaimRecord,
	type OxideL1Reader,
	type OxideRegistrationEnv,
	type OxideRegistrationSessionDeps,
	type OxideRegistrationStage,
	type OxideResumeDeps,
	type OxideSessionResult,
	type OxideSignDeps,
	type PendingRegistrationRecord,
	pubkeyToR1KeyArg,
	type RegistrationBroadcaster,
	type RegistrationBroadcastPayload,
	type RegistrationStore,
	rebuildRegistrationBroadcast,
	resumeOxideRegistration,
	type SipaFundingToken,
	seededRegistrationSalt,
	sipaEventSeen,
	startOxideRegistrationSession,
	toWebAuthnAuthArg,
	withClaimRetry,
} from "../frontCore.ts";
import { providerFor } from "../keystore/authenticator.ts";
import { readAccountFile, rememberIdentity } from "../keystore/keystore.ts";
import { CliError, errorMessage, fail, note, time } from "../output.ts";
import type { Runtime } from "./boot.ts";
import { sipaFundingTokens } from "./depositFacts.ts";
import { sipaDeployed, sweepRoutes, syncDeposits } from "./deposits.ts";
import {
	fundingSummary,
	phaseLabel,
	type RegistrationQuote,
	type RegistrationTerms,
	registrationKind,
	registrationQuote,
	type SignedClaim,
	scheduleForRecord,
	signedSchedule,
	type TokenBalance,
	termsFromClaim,
} from "./registrationQuote.ts";
import {
	bootstrapProviderFor,
	claimSponsorContext,
	type Keys,
	nameClaims,
	noteSubscribed,
	RAIL_REGISTRATION_BROADCAST,
} from "./sponsor.ts";
import { stores } from "./stores.ts";
import { networkIdOf } from "./sync.ts";

function need(value: string | undefined, field: string): string {
	if (!value || isAllZeroHex(value)) fail(`oxide manifest lacks ${field}`);
	return value;
}

// ── Keys ──────────────────────────────────────────────────────────────────────

export interface RegistrationKeys extends Keys {
	/** 0x-prefixed x‖y passkey key: the r1 key the sweep installs on the L1 account. */
	pubkeyHex: string;
	credentialId: string;
	/** Where the passkey lives: a security key, or this CLI's key file. */
	kind: "software" | "fido2";
	provider: WebAuthnAlphaAuthProvider;
}

export async function registrationKeysOf(
	rt: Runtime,
): Promise<RegistrationKeys> {
	const { unlocked, account } = await rt.account();
	const { authenticator } = unlocked;
	return {
		account,
		secretKey: unlocked.masterSecret,
		pubkeyHex: `0x${authenticator.pubkeyHex}`,
		credentialId: authenticator.credentialId,
		kind: unlocked.file.kind,
		provider: providerFor(authenticator),
	};
}

/** A seconds clock for the claim retry's waits: it ticks while a wait holds it. */
function secondsClock() {
	const clock = memoryStore(Math.floor(Date.now() / 1000));
	return {
		get: clock.get,
		subscribe(listener: () => void) {
			const off = clock.subscribe(listener);
			const timer = setInterval(
				() => clock.set(Math.floor(Date.now() / 1000)),
				1000,
			);
			return () => {
				clearInterval(timer);
				off();
			};
		},
	};
}

/** The passkey as OxideAccount's on-chain verifier takes it: the r1 key and a WebAuthn signer. */
export async function oxideAccountPasskey(
	provider: WebAuthnAlphaAuthProvider,
): Promise<AccountPasskey> {
	const [x, y] = await provider.getPubkeys();
	return {
		key: { qx: bytesToHex(x), qy: bytesToHex(y) },
		sign: async (challenge) => {
			const result = await provider.signChallenge(
				Buffer.from(challenge.slice(2), "hex"),
			);
			const clientDataJSON = Buffer.from(result.clientDataJSON).toString(
				"utf8",
			);
			const challengeIndex = clientDataJSON.indexOf('"challenge":');
			const typeIndex = clientDataJSON.indexOf('"type":');
			if (challengeIndex < 0 || typeIndex < 0)
				throw new Error(
					"the passkey response is missing its challenge or type",
				);
			return toWebAuthnAuthArg({
				signature: bytesToHex(result.signature),
				webauthn: {
					authenticatorData: bytesToHex(result.authenticatorData),
					clientDataJSON,
					challengeIndex,
					typeIndex,
				},
			});
		},
	};
}

export function accountServiceFor(
	rt: Runtime,
	keys: Keys,
): AccountServiceClient {
	const url = rt.config.accountServiceUrl.value;
	if (!url)
		fail(
			"the config profile names no account service, so no NameClaim can be signed",
			"set accountService.url",
		);
	// The sandbox service runs its gate as a pass-through; the bootstrap subject still names the claim's owner.
	return new AccountServiceClient(url, {
		testMode: rt.network === Network.SANDBOX,
		bootstrapProvider: bootstrapProviderFor(keys.secretKey),
		now: () => Date.now(),
	});
}

/**
 * The account service's edge answers a bare 403 to a request from a country or region it blocks,
 * which front-core reads as a refusal with no reason. Say what it most likely is.
 */
async function refusedAtEdge<T>(
	rt: Runtime,
	request: () => Promise<T>,
): Promise<T> {
	try {
		return await request();
	} catch (err) {
		const e = err as {
			code?: string;
			detail?: string;
			data?: { status?: string };
		};
		if (
			e.code === "accountService.refused" &&
			e.data?.status === "403" &&
			e.detail === "Forbidden"
		)
			fail(
				`the account service at ${rt.config.accountServiceUrl.value} answered 403 Forbidden, so no claim was signed`,
				"it does not serve some countries and regions; run the command from a supported location",
			);
		throw err;
	}
}

// ── Context: the chain facts every registration command reads once ──────────────

const SCHEDULE_ABI = parseAbi([
	"function REGISTRATION_MIN() view returns (uint256)",
	"function REGISTRATION_FEE() view returns (uint256)",
	"function beneficiaries(uint256) view returns (address)",
	"function nextBeneficiaryId() view returns (uint256)",
]);

/** The registration records, read by account as the CLI's commands ask for them. */
export interface PendingRegistrations {
	store: RegistrationStore;
	/** Every record, newest first. */
	list(): Promise<PendingRegistrationRecord[]>;
	/** The newest record of the L1 account. */
	get(account: string): Promise<PendingRegistrationRecord | null>;
	/** The newest record still in flight, of one wallet when `l2Address` names it. */
	current(l2Address?: string): Promise<PendingRegistrationRecord | null>;
}

export function pendingRegistrations(
	store: RegistrationStore,
): PendingRegistrations {
	const records = async () =>
		[...(await loadRecords(store.view))].sort(
			(a, b) => b.startTime - a.startTime,
		);
	return {
		store,
		list: records,
		get: async (account) => latestOf(await records(), account),
		current: async (l2Address) =>
			currentRegistration(await records(), l2Address),
	};
}

/** Sessions, ticks and rebuilds take turns: two ticks would double-broadcast. */
const registrationTurn = createTurn();
const registrationPace = createPace();

export interface RegistrationContext {
	env: OxideRegistrationEnv;
	l1: OxideL1Reader;
	portal: Address;
	feeToken: SipaFundingToken;
	fundingTokens: [SipaFundingToken, ...SipaFundingToken[]];
	/** The controller's immutable schedule: what a claim without signed terms pays. */
	schedule: RegistrationSchedule;
	/** The controller when the deployment has one, else the registry, which then holds the schedule. */
	scheduleSource: Address;
	pending: PendingRegistrations;
}

export async function registrationContext(
	rt: Runtime,
): Promise<RegistrationContext> {
	const env = await rt.env();
	const portal = (rt.config.addressOverrides.portal ??
		rt.config.oxide.portal) as Address;
	const controller = rt.tuple.registrationController;
	const scheduleSource = (
		controller && !isAllZeroHex(controller) ? controller : env.registry
	) as Address;
	const token = env.feeToken;
	const [symbol, decimals, min, fee] = await Promise.all([
		rt.l1.readContract({
			address: token,
			abi: erc20Abi,
			functionName: "symbol",
		}),
		rt.l1.readContract({
			address: token,
			abi: erc20Abi,
			functionName: "decimals",
		}),
		rt.l1.readContract({
			address: scheduleSource,
			abi: SCHEDULE_ABI,
			functionName: "REGISTRATION_MIN",
		}),
		rt.l1.readContract({
			address: scheduleSource,
			abi: SCHEDULE_ABI,
			functionName: "REGISTRATION_FEE",
		}),
	]);
	const feeToken: SipaFundingToken = { address: token, symbol, decimals };
	const registrations = stores(rt.storage).registrations;
	await registrations.ready;
	const pending = pendingRegistrations(registrations);
	return {
		env,
		l1: createOxideL1Reader(rt.l1),
		portal,
		feeToken,
		fundingTokens: sipaFundingTokens(rt.network, feeToken),
		schedule: { min, fee },
		scheduleSource,
		pending,
	};
}

export const predictedL1Account = (
	ctx: RegistrationContext,
	keys: Keys,
): Promise<Address> =>
	ctx.l1.predictAccountAddress(
		ctx.env.factory,
		deriveBootstrapKey(keys.secretKey).address,
	);

// ── Terms: what the claim server quoted, kept beside the record ─────────────────

const TERMS_PREFIX = "zkmoney.registration.terms/v1/";
const termsKey = (account: string, tag: string) =>
	`${TERMS_PREFIX}${account.toLowerCase()}:${tag.toLowerCase()}`;

export async function saveRegistrationTerms(
	rt: Runtime,
	terms: RegistrationTerms,
): Promise<void> {
	await rt.storage.setItem(
		termsKey(terms.account, terms.tag),
		JSON.stringify(terms),
	);
}

export async function loadRegistrationTerms(
	rt: Runtime,
	account: string,
	tag: string,
): Promise<RegistrationTerms | undefined> {
	const raw = await rt.storage.getItem(termsKey(account, tag));
	return raw ? (JSON.parse(raw) as RegistrationTerms) : undefined;
}

export function quoteForRecord(
	ctx: RegistrationContext,
	record: Pick<PendingRegistrationRecord, "fee">,
	terms: RegistrationTerms | undefined,
): RegistrationQuote {
	return registrationQuote(
		scheduleForRecord(record, terms, ctx.schedule),
		registrationKind(terms?.reduced),
	);
}

// ── Collaborators the machine takes ────────────────────────────────────────────

/** The deployment's L2 token, registered in this PXE: it sends the recipient their `SIPA` event. */
async function oxideToken(rt: Runtime): Promise<OxideTokenContract> {
	const address = AztecAddress.fromStringUnsafe(
		need(rt.tuple.l2Token, "l2Token"),
	);
	const artifact = await rt.contractService.getArtifactForContract(
		DEFAULT_CONTRACTS.oxideToken,
		address,
	);
	await ensureContractRegisteredInPXE(
		rt.pxe as never,
		rt.node,
		address,
		async () => artifact,
	);
	return OxideTokenContract.at(address, artifact, rt.wallet as never);
}

/** Oxide's Broadcaster, registered in this PXE: nothing else registers it before the wallet opens. */
async function broadcasterContract(rt: Runtime): Promise<BroadcasterContract> {
	const address = AztecAddress.fromStringUnsafe(
		need(rt.tuple.l2Broadcaster, "l2Broadcaster"),
	);
	const artifact = await rt.broadcasterArtifact(address.toString());
	await ensureContractRegisteredInPXE(
		rt.pxe as never,
		rt.node,
		address,
		async () => artifact,
	);
	return BroadcasterContract.at(address, artifact, rt.wallet as never);
}

/**
 * Publishes the registration SIPA to relayers: the token's `SIPA` event to this account plus one
 * sweep operation per funding token, in one batch on the one-shot `registration-broadcast` rail.
 * The batch subscribes against the NameClaim and pays for itself, so the fresh claim is cached
 * first: the subscribe leg cannot recover it from a registry that has not logged it yet. Resolves
 * with the tx hash once mined; throws on failure.
 */
export function registrationBroadcaster(
	rt: Runtime,
	keys: Keys,
	tag: string,
): RegistrationBroadcaster {
	return async (payload, attempt = {}) => {
		const tuple = rt.tuple;
		const address = keys.account.getAddress();
		const routes = await sweepRoutes(rt, "registration");
		const deployed = await sipaDeployed(rt, {
			sipa: payload.sipaAddress,
			intent: OxideSipaIntent.Registration,
			deployArgs: payload.sipaArgs,
			intentData: payload.registrationData,
			routes,
		});
		await nameClaims(rt).put({
			address: address.toString(),
			handle: tag,
			nameHash: composeWireNameHash(tag, need(tuple.ensDomain, "ensDomain")),
			nonce: String(payload.domainAuth.nonce),
			deadline: String(payload.domainAuth.deadline),
			signature: payload.domainAuth.signature,
			...(payload.signedTerms.signature !== "0x"
				? {
						terms: {
							fee: String(payload.signedTerms.fee),
							minDeposit: String(payload.signedTerms.minDeposit),
							nonce: String(payload.signedTerms.nonce),
							deadline: String(payload.signedTerms.deadline),
							signature: payload.signedTerms.signature,
						},
					}
				: {}),
		});
		const sponsor = await claimSponsorContext(
			rt,
			RAIL_REGISTRATION_BROADCAST,
			tag,
		);
		const { fpcAddress, fpcArtifact, railId, policy, subscribe } = sponsor;
		const [token, broadcaster] = await Promise.all([
			oxideToken(rt),
			broadcasterContract(rt),
		]);
		const interactions = buildSipaSweepBroadcasts(token, broadcaster, {
			recipient: AztecAddress.fromStringUnsafe(payload.recipient),
			sharedSecretSalt: Fr.fromString(payload.sharedSecretSalt),
			resweepable: payload.sipaArgs.resweepable,
			intentHash: payload.sipaArgs.intentHash,
			sipa: payload.sipaAddress,
			deployed,
			sipaFactory: sipaFactoryOf(tuple, OxideSipaIntent.Registration),
			intent: OxideSipaIntent.Registration,
			deployArgs: payload.sipaArgs,
			intentData: payload.registrationData,
			proofs:
				"recoveryAddress" in payload.sipaArgs
					? encodeLegacyRegistrationProofs({
							consentSig: payload.consentSig,
							domainAuth: payload.domainAuth,
							signedTerms: payload.signedTerms,
							r1Install: payload.r1Install as never,
						})
					: encodeRegistrationProofs({
							consentSig: payload.consentSig,
							bootstrap: payload.bootstrap,
							domainAuth: payload.domainAuth,
							signedTerms: payload.signedTerms,
							r1Install: payload.r1Install,
						}),
			operationExecutor: need(
				tuple.operationExecutor,
				"operationExecutor",
			) as Address,
			chainId: BigInt(rt.config.l1ChainId),
			routes,
		});
		// The recovery entries ride the broadcast, as the web wallet's registration posts them.
		const recovery = await noticeboardPostInteractions(
			rt.wallet,
			rt.contractService,
			payload.recovery,
		);
		const innerCalls = (
			await Promise.all(
				[...interactions, ...recovery].map((call) => call.request()),
			)
		).flatMap((p) => p.calls);
		const common = {
			fpcAddress,
			fpcArtifact,
			railId,
			policy,
			user: address,
			innerCalls,
			classWitnesses: [],
		};
		const txPayload = subscribe
			? await buildClaimSubscribePayload({ ...common, gate: subscribe.gate })
			: await buildClaimSponsorPayload(common);
		// NO_FROM: the entrypoint's subscription is the eligibility, not a signature over the broadcast.
		const { receipt } = await rt.wallet.sendTx(txPayload, {
			...attempt,
			from: NO_FROM,
			sendMessagesAs: address,
			additionalScopes: [address],
			fee: claimFpcSponsoredFee(policy, innerCalls),
		});
		noteSubscribed(keys.account, sponsor);
		return receipt.txHash.toString();
	};
}

/**
 * Whether the broadcast mined: the `SIPA` event it sends this account is in the PXE, read at the
 * chain head and matched by the salt and intent the deposit rail seeded.
 */
async function registrationBroadcastSeen(
	rt: Runtime,
	record: PendingRegistrationRecord,
): Promise<boolean> {
	const store = stores(rt.storage).deposits;
	await store.ready;
	const deposit = await store.get(record.sipaAddress);
	const salt = deposit?.messageSecret;
	const intentHash = deposit?.origin?.intentHash;
	if (!salt || !intentHash)
		throw new Error(`registration deposit ${record.sipaAddress} is not seeded`);
	// The token's immutables are stored before its events are read.
	await oxideToken(rt);
	return sipaEventSeen(rt.wallet, rt.tuple, record.l2Address, {
		salt,
		intentHash,
	});
}

/** Maps a nameHash the registry holds back to a tag this wallet knows. */
function localTagResolver(rt: Runtime, ctx: RegistrationContext) {
	return async (nameHash: Hex): Promise<string | null> => {
		const known = [
			readAccountFile(rt.config.home, rt.config.dir)?.identity?.tag,
			...(await ctx.pending.list()).map((r) => r.tag),
		];
		for (const tag of known) {
			const match = matchWireNameHash(tag, ctx.env.ensDomain, nameHash);
			if (match) return match;
		}
		return null;
	};
}

async function signDepsFor(
	rt: Runtime,
	ctx: RegistrationContext,
	keys: RegistrationKeys,
): Promise<OxideSignDeps> {
	const accountService = accountServiceFor(rt, keys);
	accountService.signDomain = reportingFailure(
		"the account service did not re-sign the claim",
		accountService.signDomain.bind(accountService),
	);
	return {
		masterSecret: keys.secretKey,
		accountService,
		r1Key: pubkeyToR1KeyArg(keys.pubkeyHex),
		passkey: await oxideAccountPasskey(keys.provider),
		credentialId: keys.credentialId,
		nonDiscoverable: () => false,
		passkeyFacts: () => ({ securityKey: keys.kind === "fido2" }),
		l1: ctx.l1,
		deriveRegistrationSipa: createRegistrationSipaDeriver({
			publicClient: rt.l1,
			env: ctx.env,
			tuple: rt.tuple,
		}),
		seedSipaDeposit: depositSeeder(rt, ctx),
		seededSipaSalt: seededRegistrationSalt(stores(rt.storage).deposits),
	};
}

/** Records the deposit's claim inputs for the SIPA rail: discovery cannot tell a registration deposit from a plain one. */
function depositSeeder(rt: Runtime, ctx: RegistrationContext) {
	return makeRegistrationDepositSeeder(stores(rt.storage).deposits, {
		feeToken: ctx.env.feeToken,
		l1ChainId: ctx.env.l1ChainId,
		networkId: networkIdOf(rt),
		now: () => Date.now(),
	});
}

// ── Session ────────────────────────────────────────────────────────────────────

export interface StartOptions {
	onStage?: (stage: OxideRegistrationStage) => void;
	/** A live record for another tag that this session's record replaces. */
	replaced?: PendingRegistrationRecord;
}

export interface StartedRegistration {
	result: OxideSessionResult;
	/** The claim the account service signed, hold included; absent when the name was already ours. */
	claim?: SignedClaim;
}

/**
 * Prechecks the name, signs the claim, derives the deposit address and checkpoints the record. The
 * caller publishes the broadcast payload the result carries.
 */
export async function startRegistration(
	rt: Runtime,
	ctx: RegistrationContext,
	keys: RegistrationKeys,
	tag: string,
	opts: StartOptions = {},
): Promise<StartedRegistration> {
	const accountService = accountServiceFor(rt, keys);
	const sign = await signDepsFor(rt, ctx, keys);
	let claim: NameClaimResponse | undefined;
	const deps: OxideRegistrationSessionDeps = {
		now: () => Date.now(),
		turn: registrationTurn,
		registrations: ctx.pending.store,
		tag,
		env: ctx.env,
		masterSecret: keys.secretKey,
		l2Address: keys.account.getAddress().toString() as Hex,
		accountService: {
			signDomain: async (req) => {
				claim = await withClaimRetry(
					() => refusedAtEdge(rt, () => accountService.signDomain(req)),
					{
						onWait: (reason) =>
							note(
								`${time(Date.now())}  waiting for the claim server (${reason})`,
							),
						now: () => Date.now(),
						seconds: secondsClock(),
					},
				);
				return claim;
			},
		},
		scheduleFee: async () => ctx.schedule.fee,
		r1Key: sign.r1Key,
		passkey: sign.passkey,
		credentialId: sign.credentialId,
		passkeyFacts: sign.passkeyFacts,
		seedSipaDeposit: sign.seedSipaDeposit,
		l1: ctx.l1,
		deriveRegistrationSipa: sign.deriveRegistrationSipa,
		resolveLocalTag: localTagResolver(rt, ctx),
		onStage: opts.onStage,
		...(opts.replaced
			? {
					replaced: {
						sipaAddress: opts.replaced.sipaAddress,
						refunded: false,
						broadcastSpent:
							opts.replaced.broadcast ||
							opts.replaced.replaced?.broadcastSpent === true,
					},
				}
			: {}),
	};
	const result = await startOxideRegistrationSession(deps);
	if (claim && result.status === "awaiting_deposit")
		await saveRegistrationTerms(
			rt,
			termsFromClaim(result.oxideAccount, tag, claim),
		);
	return { result, claim };
}

// ── Resume: detection ticks, funding reads ─────────────────────────────────────

/** front-core's rebuild reads a failed claim request as a wait; say why first. */
function reportingFailure<A extends unknown[], R>(
	what: string,
	fn: (...args: A) => Promise<R>,
) {
	return async (...args: A): Promise<R> => {
		try {
			return await fn(...args);
		} catch (err) {
			note(`note: ${what}: ${errorMessage(err)}`);
			throw err;
		}
	};
}

/**
 * front-core's reader over the deposit rail's records, which the deposit sync keeps current: a
 * registration address's funding and sweeps are what that sync last observed, not a live L1 read.
 */
function registrationDepositReader(
	rt: Runtime,
	ctx: RegistrationContext,
	termsFor?: (
		account: string,
	) => { fee: bigint; minDeposit: bigint } | undefined,
) {
	return createRegistrationDepositReader({
		publicClient: rt.l1,
		registrationRoute: deploymentSipaRoute(
			rt.tuple,
			OxideSipaIntent.Registration,
		),
		registry: ctx.env.registry,
		registrationController: ctx.scheduleSource,
		store: stores(rt.storage).deposits,
		termsFor,
	});
}

/**
 * One pass of the deposit rail's observation, which is where a registration tick reads the
 * address's funding and sweeps from. A pass that fails leaves the records as they were.
 */
export async function observeDeposits(rt: Runtime): Promise<void> {
	await syncDeposits(rt).catch((err) => {
		if (process.env.ZKMONEY_DEBUG)
			note(`note: deposit observation failed: ${errorMessage(err)}`);
	});
}

/** The resume machine's collaborators. A tick only observes; the register command publishes. */
export async function resumeDeps(
	rt: Runtime,
	ctx: RegistrationContext,
): Promise<OxideResumeDeps> {
	// `termsFor` is synchronous, so the stored terms are read up front for every record.
	const terms = new Map<string, RegistrationTerms>();
	const records = await ctx.pending.list();
	for (const record of records) {
		const stored = await loadRegistrationTerms(rt, record.account, record.tag);
		if (stored) terms.set(record.account.toLowerCase(), stored);
	}
	return {
		env: ctx.env,
		l1: ctx.l1,
		deposits: registrationDepositReader(rt, ctx, (account) => {
			const stored = terms.get(account.toLowerCase());
			const record = latestOf(records, account);
			const schedule = signedSchedule(stored);
			return schedule &&
				(record?.fee === undefined || schedule.fee === BigInt(record.fee))
				? { fee: schedule.fee, minDeposit: schedule.min }
				: undefined;
		}),
		now: () => Date.now(),
		turn: registrationTurn,
		registrations: ctx.pending.store,
		close: async (record, event) => {
			await ctx.pending.store.apply(record.sipaAddress, event);
		},
		pace: registrationPace,
		sweepSent: async (sipa, txHash) =>
			void (await stores(rt.storage).deposits.apply(sipa, {
				type: "sweepSent",
				txHash,
			})),
		resolveLocalTag: localTagResolver(rt, ctx),
	};
}

// ── Publishing: owed by the register command once it has shown the address ──────

/** A payload whose claim or signed terms lapse sooner than this is signed again, not sent. */
const PAYLOAD_MARGIN_MS = 30_000;

/** When the sweep stops accepting the payload: its claim's deadline, or its signed terms' if sooner. */
function payloadDeadlineMs(payload: RegistrationBroadcastPayload): number {
	const claim = payload.domainAuth.deadline;
	const terms = payload.signedTerms.deadline;
	return Number(terms > 0n && terms < claim ? terms : claim) * 1000;
}

/** Whether the address still needs its broadcast. A spent rail leaves only a manual sweep. */
export const broadcastOwed = (record: PendingRegistrationRecord): boolean =>
	!isTerminalRegistrationPhase(record.phase) &&
	!record.broadcast &&
	record.replaced?.broadcastSpent !== true;

/** An attempt at publishing the record's address, when one is due; true once relayers can see it. */
export type RegistrationPublisher = (
	record: PendingRegistrationRecord,
) => Promise<boolean>;

/**
 * How long a failed broadcast holds the next attempt off, by how many failed in a row. It mirrors
 * `RETRY_BACKOFF_MS` in front-core's engine/deposits/sipaDepositTransition.ts, which front-core
 * does not export.
 */
const BROADCAST_BACKOFF_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000];
const broadcastBackoff = (failures: number): number =>
	BROADCAST_BACKOFF_MS[Math.min(failures, BROADCAST_BACKOFF_MS.length) - 1] ??
	0;

/** `payload` while it is this record's and its claim outlives the margin. */
function livePayload(
	payload: RegistrationBroadcastPayload | undefined,
	record: PendingRegistrationRecord,
): RegistrationBroadcastPayload | undefined {
	if (payload?.sipaAddress.toLowerCase() !== record.sipaAddress.toLowerCase())
		return undefined;
	return payloadDeadlineMs(payload) > Date.now() + PAYLOAD_MARGIN_MS
		? payload
		: undefined;
}

/** A rebuild that ended the registration: there is nothing left to publish. */
function failClosed(
	record: PendingRegistrationRecord,
	outcome: "failed" | "taken",
): never {
	if (outcome === "taken")
		fail(
			`@${record.tag} went to another account before its address was published`,
			"pick another tag",
		);
	fail(
		"the registration cannot go on from this record",
		`run \`zkmoney register status\`, then \`zkmoney register ${record.tag}\` again`,
	);
}

/**
 * Publishes a record's address as the web wallet's broadcast ledger does: the chain is asked first,
 * so a broadcast that already landed costs a read, not a proof; then `payload`, the session's own,
 * while its claim is live, else a rebuild that re-requests the claim and re-signs the consent. An
 * attempt that does not land backs the next one off; a rebuild that ends the registration fails.
 */
export function registrationPublisher(
	rt: Runtime,
	ctx: RegistrationContext,
	keys: RegistrationKeys,
	payload?: RegistrationBroadcastPayload,
): RegistrationPublisher {
	let failures = 0;
	let dueAt = 0;
	/** The payload this attempt sends; none when the rail is spent or the claim server asks to wait. */
	const signedFor = async (record: PendingRegistrationRecord) => {
		const live = livePayload(payload, record);
		if (live) return live;
		const rebuilt = await rebuildRegistrationBroadcast(
			await resumeDeps(rt, ctx),
			record,
			await signDepsFor(rt, ctx, keys),
		);
		switch (rebuilt.kind) {
			case "payload":
				return rebuilt.payload;
			case "closed":
				return failClosed(record, rebuilt.outcome);
			case "wait":
				note(
					`note: not published yet; trying again in ${Math.ceil(rebuilt.ms / 1000)}s`,
				);
				dueAt = Date.now() + rebuilt.ms;
				return undefined;
			case "spent":
				return undefined;
			default: {
				const unhandled: never = rebuilt;
				return unhandled;
			}
		}
	};
	return async (record) => {
		if (!broadcastOwed(record)) return record.broadcast;
		if (Date.now() < dueAt) return false;
		try {
			const seen = await registrationBroadcastSeen(rt, record).catch(
				() => false,
			);
			if (!seen) {
				const signed = await signedFor(record);
				if (!signed) return false;
				await registrationBroadcaster(rt, keys, record.tag)(signed);
			}
			await ctx.pending.store.broadcastSent(record.sipaAddress);
			return true;
		} catch (err) {
			if (err instanceof CliError) throw err;
			note(`note: the broadcast failed: ${errorMessage(err)}`);
			failures += 1;
			dueAt = Date.now() + broadcastBackoff(failures);
			return false;
		}
	};
}

export interface RegistrationProgress {
	record: PendingRegistrationRecord;
	balances: TokenBalance[];
	swept: boolean;
	/** true: the registry names this account for the name; null: it names another; false: nobody yet. */
	registered: boolean | null;
	floor?: bigint;
	terms?: RegistrationTerms;
}

export async function readRegistrationProgress(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
): Promise<RegistrationProgress> {
	const sipa = record.sipaAddress as Address;
	const [balances, sweeps, owner, terms] = await Promise.all([
		Promise.all(
			ctx.fundingTokens.map(async (token) => ({
				token,
				balance: await rt.l1.readContract({
					address: token.address,
					abi: erc20Abi,
					functionName: "balanceOf",
					args: [sipa],
				}),
			})),
		),
		registrationDepositReader(rt, ctx).readSweeps(sipa),
		ctx.l1.readUserAddress(ctx.env.registry, record.nameHash),
		loadRegistrationTerms(rt, record.account, record.tag),
	]);
	const ours = owner.toLowerCase() === record.account.toLowerCase();
	const registered = owner === zeroAddress ? false : ours || null;
	const schedule = scheduleForRecord(record, terms, ctx.schedule);
	return {
		record,
		balances,
		swept: sweeps.length > 0,
		registered,
		floor: schedule ? registrationFloor(schedule) : undefined,
		terms,
	};
}

/** The newest record still in flight, else the newest of any phase. */
export async function latestRegistration(
	ctx: RegistrationContext,
	l2Address?: string,
): Promise<PendingRegistrationRecord | null> {
	return (
		(await ctx.pending.current(l2Address)) ??
		(await ctx.pending.list())[0] ??
		null
	);
}

export type WaitOutcome =
	| "confirmed"
	| "taken"
	| "failed"
	| "needs_recovery"
	| "timeout";

export interface WaitOptions {
	timeoutMs: number;
	intervalMs: number;
	/** One progress line, without its timestamp. */
	onLine: (line: string) => void;
	publish: RegistrationPublisher;
}

/** Reports each change in the record's broadcast, holdings, sweep and phase once. */
function progressReporter(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	onLine: (line: string) => void,
) {
	let lastFunding: string | undefined;
	let lastPhase = record.phase;
	let lastBroadcast = record.broadcast;
	let lastSwept = record.sweptAt !== undefined;
	const reportHoldings = ({ balances, swept }: RegistrationProgress) => {
		const funding = fundingSummary(balances);
		if (funding !== lastFunding) {
			const held = balances.some((b) => b.balance > 0n);
			if (lastFunding !== undefined || held)
				onLine(`deposit address holds ${funding}`);
			lastFunding = funding;
		}
		if (swept && !lastSwept) {
			lastSwept = true;
			onLine("swept; waiting for the registry");
		}
	};
	return async (current: PendingRegistrationRecord): Promise<void> => {
		const terminal = isTerminalRegistrationPhase(current.phase);
		if (current.broadcast !== lastBroadcast) {
			lastBroadcast = current.broadcast;
			if (current.broadcast) onLine("relayers notified");
		}
		if (!terminal) {
			const progress = await readRegistrationProgress(rt, ctx, current).catch(
				() => undefined,
			);
			if (progress) reportHoldings(progress);
		}
		if (current.phase !== lastPhase) {
			lastPhase = current.phase;
			// The tick that finds a sweep also stamps the record funded, which the sweep line supersedes.
			if (!terminal && current.sweptAt === undefined)
				onLine(phaseLabel(current.phase));
		}
	};
}

/**
 * Ticks the record until the registry names the account, the name is lost, or `timeoutMs` passes.
 * Until the relayers have heard about the address, a tick publishes it when an attempt is due, and
 * every change in what the address holds or in the record's phase is reported once.
 */
export async function waitForRegistration(
	rt: Runtime,
	ctx: RegistrationContext,
	record: PendingRegistrationRecord,
	opts: WaitOptions,
): Promise<WaitOutcome> {
	const deps = await resumeDeps(rt, ctx);
	const deadline = Date.now() + opts.timeoutMs;
	const expected = { account: record.account, nameHash: record.nameHash };
	const report = progressReporter(rt, ctx, record, opts.onLine);
	const latest = async () => (await ctx.pending.get(record.account)) ?? record;
	for (;;) {
		await observeDeposits(rt);
		const { outcome } = await resumeOxideRegistration(deps, {
			expectedRecord: expected,
		});
		await opts.publish(await latest());
		await report(await latest());
		if (
			outcome === "confirmed" ||
			outcome === "taken" ||
			outcome === "failed" ||
			outcome === "needs_recovery"
		)
			return outcome;
		if (Date.now() >= deadline) return "timeout";
		await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
	}
}

// ── Outcome: identity and the NameClaim cache ──────────────────────────────────

/**
 * Cache the `NameClaimed` entry the registry holds, the artifact the first sponsored batch
 * subscribes with. Never the signer's response: a re-issued claim carries another nonce.
 */
export async function cacheNameClaimFromLog(
	rt: Runtime,
	ctx: RegistrationContext,
	subject: Pick<PendingRegistrationRecord, "account" | "tag" | "l2Address">,
): Promise<NameClaimRecord | null> {
	const log = await readNameClaimLog(
		rt.l1 as never,
		ctx.env.registry,
		subject.account as Address,
	);
	if (!log) return null;
	const record: NameClaimRecord = {
		address: subject.l2Address,
		handle: subject.tag,
		nameHash: log.nameHash,
		signature: log.signature,
		nonce: log.nonce,
		deadline: log.deadline,
	};
	await nameClaims(rt).put(record);
	return record;
}

/** What a confirmed name owes: the identity in the account file and the claim in the cache. */
export async function rememberRegistered(
	rt: Runtime,
	ctx: RegistrationContext,
	subject: Pick<PendingRegistrationRecord, "account" | "tag" | "l2Address">,
): Promise<void> {
	rememberIdentity(rt.config.home, rt.config.dir, {
		l2Address: subject.l2Address,
		l1Account: subject.account,
		tag: subject.tag,
	});
	await cacheNameClaimFromLog(rt, ctx, subject).catch((err: unknown) =>
		note(
			`note: the NameClaim was not cached (${errorMessage(err)}); the first sponsored batch reads the log`,
		),
	);
}

// ── Funding from an L1 key ─────────────────────────────────────────────────────

export const L1_PRIVATE_KEY_ENV = "ZKMONEY_L1_PRIVATE_KEY";

/** Sends `total` of the fee token from the key in `ZKMONEY_L1_PRIVATE_KEY` to the deposit address. */
export async function fundRegistration(
	rt: Runtime,
	ctx: RegistrationContext,
	sipaAddress: Address,
	total: bigint,
	privateKey: Hex,
): Promise<{ hash: Hex; from: Address }> {
	const account = privateKeyToAccount(privateKey);
	const token = ctx.feeToken;
	const balance = await rt.l1.readContract({
		address: token.address,
		abi: erc20Abi,
		functionName: "balanceOf",
		args: [account.address],
	});
	if (balance < total)
		fail(
			`${account.address} holds ${balance} base units of ${token.symbol}, less than the ${total} to send`,
			`fund it, or send the deposit from another wallet`,
		);
	const client = createWalletClient({
		account,
		chain: rt.l1Chain,
		transport: http(rt.config.l1RpcUrl.value, { timeout: 20_000 }),
	});
	const hash = await client.writeContract({
		address: token.address,
		abi: erc20Abi,
		functionName: "transfer",
		args: [sipaAddress, total],
	});
	return { hash, from: account.address };
}
