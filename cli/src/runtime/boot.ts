/**
 * One process, one wallet: the Aztec node client, a PXE over an on-disk store, the ObsidionWallet
 * on top, the ContractService fed by the config profile, and the oxide environment read from the
 * manifest. A command that uses the account unlocks it and builds the TokenService; one that submits
 * a token batch also connects the enclave's co-signer.
 */
import { join } from "node:path";
import type { AztecNode } from "@aztec-labs/aztec.js/node";
import type { PXE } from "@aztec-labs/pxe/server";
import { createPXE, getPXEConfig } from "@aztec-labs/pxe/server";
import type { ContractArtifact } from "@aztec-labs/stdlib/abi";
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address";
import { createArtifactPinResolver } from "@obsidion/config-client";
import { isAllZeroHex, loadOxideManifestTuple } from "@obsidion/core/oxide";
import type { OxideEnvTuple } from "@obsidion/core/types";
import {
	ContractService,
	createClassArtifactResolver,
	createNode,
	getBroadcasterArtifact,
	type Network,
	NodeContractServiceStorage,
	type ObsidionAccount,
	ObsidionWallet,
	type OxideTokenImmutables,
	type RegisteredTeeSigner,
	readNetworkId,
	resolveInstanceArtifact,
	TokenService,
} from "@obsidion/sdk";
import { OxidePortalContract } from "@oxide/l1-contracts/oxide_portal.js";
import {
	type Chain,
	createPublicClient,
	type Hex,
	http,
	type PublicClient,
} from "viem";
import { foundry, mainnet, sepolia } from "viem/chains";
import { type CliConfig, type Flags, loadConfig } from "../config.ts";
import {
	type OxideRegistrationEnv,
	oxideEnvFromTuple,
	portalTokenImmutables,
	resolveOxideAccountFactory,
} from "../frontCore.ts";
import { providerFor } from "../keystore/authenticator.ts";
import {
	rememberIdentity,
	type UnlockedAccount,
	unlockAccount,
} from "../keystore/keystore.ts";
import { fail, note } from "../output.ts";
import { FileStorageAdapter } from "../storage.ts";
import { once } from "./once.ts";
import { resolverOperatorRecord } from "./resolverOperator.ts";
import { connectTeeSigner } from "./tee.ts";

export interface Runtime {
	config: CliConfig;
	network: Network;
	node: AztecNode;
	pxe: PXE;
	wallet: ObsidionWallet;
	contractService: ContractService;
	tuple: OxideEnvTuple;
	l1: PublicClient;
	l1Chain: Chain;
	storage: FileStorageAdapter;
	/** The reviewed artifact for Oxide's Broadcaster at `address`, by its on-chain class. */
	broadcasterArtifact(address: string): Promise<ContractArtifact>;
	/** The oxide registration environment; built on demand because it needs L1 reads. */
	env(): Promise<OxideRegistrationEnv>;
	/** The signing account, unlocked from the keystore; a security key asserts once here. */
	account(): Promise<{ unlocked: UnlockedAccount; account: ObsidionAccount }>;
	/** The enclave's co-signer for token batches, connected on first use. */
	teeSigner(): Promise<RegisteredTeeSigner>;
	/** The account's token service. A read needs no more, so it needs no enclave. */
	tokenService(): Promise<TokenService>;
	/** The same token service with the co-signer attached, for the step that submits a batch. */
	signingTokenService(): Promise<TokenService>;
	close(): Promise<void>;
}

export function l1ChainFor(chainId: number): Chain {
	if (chainId === mainnet.id) return mainnet;
	if (chainId === sepolia.id) return sepolia;
	if (chainId === foundry.id) return foundry;
	return { ...foundry, id: chainId, name: `Chain ${chainId}` };
}

export const storagePath = (config: CliConfig) =>
	join(config.home, config.rollupDir, "store.json");

/** The registration controller is the one contract the manifest does not carry; the registry names it. */
async function withRegistrationController(
	l1: PublicClient,
	tuple: OxideEnvTuple,
): Promise<OxideEnvTuple> {
	if (
		(tuple.registrationController &&
			!isAllZeroHex(tuple.registrationController)) ||
		!tuple.registry
	)
		return tuple;
	const controller = (await l1.readContract({
		address: tuple.registry as Hex,
		abi: [
			{
				type: "function",
				name: "registrationController",
				stateMutability: "view",
				inputs: [],
				outputs: [{ type: "address" }],
			},
		],
		functionName: "registrationController",
	})) as Hex;
	return isAllZeroHex(controller)
		? tuple
		: { ...tuple, registrationController: controller };
}

/** What a command that only reads gets: no PXE, no keystore, no store, so it cannot sign or write. */
export type ReadOnlyRuntime = Pick<
	Runtime,
	"config" | "network" | "node" | "tuple" | "l1" | "l1Chain"
>;

export async function bootReadOnly(opts: Flags = {}): Promise<ReadOnlyRuntime> {
	const config = await loadConfig(opts);
	const network = config.network as Network;
	const l1Chain = l1ChainFor(config.l1ChainId);
	const l1 = createPublicClient({
		chain: l1Chain,
		transport: http(config.l1RpcUrl.value, { timeout: 20_000 }),
	}) as PublicClient;
	const manifest = await loadOxideManifestTuple({
		manifestUrl: config.oxide.manifestUrl,
		portal: config.addressOverrides.portal ?? config.oxide.portal,
		network,
		expectedGitSha: config.oxide.expectedGitSha,
	});
	const tuple = await withRegistrationController(l1, {
		...manifest,
		...(config.addressOverrides.registry
			? { registry: config.addressOverrides.registry }
			: {}),
		...(config.addressOverrides.token
			? { token: config.addressOverrides.token }
			: {}),
	});
	const node = createNode(config.nodeUrl.value, config.nodeApiKey);
	return { config, network, node, tuple, l1, l1Chain };
}

/**
 * The token is counterfactual: its private functions read its immutables from the PXE, so every
 * PXE that calls it stores them first. They are read off the token's L1 portal, once per process.
 */
function tokenImmutablesSource(l1: PublicClient, tuple: OxideEnvTuple) {
	const portal = new OxidePortalContract(
		l1 as unknown as ConstructorParameters<typeof OxidePortalContract>[0],
		tuple.portal as Hex,
	);
	const immutables = once(() =>
		portalTokenImmutables(portal, tuple.l2TokenImmutables),
	);
	return (token: AztecAddress): Promise<OxideTokenImmutables> => {
		if (token.toString().toLowerCase() !== tuple.l2Token.toLowerCase())
			throw new Error(
				`no immutables are known for token ${token}; the manifest names ${tuple.l2Token}`,
			);
		return immutables();
	};
}

/** The PXE over this rollup's directory, and the wallet on it. */
async function openWallet(read: ReadOnlyRuntime) {
	const { config, network, node, tuple, l1 } = read;
	const pxe = await createPXE(
		node,
		{
			...getPXEConfig(),
			proverEnabled: true,
			autoSync: false,
			dataDirectory: join(config.home, config.rollupDir, "pxe"),
		},
		{ loggers: {} },
	);
	// Contracts resolve to the artifacts the profile's manifest pins for their on-chain class, as in
	// the web wallet; the bundled artifacts are another build of the same contracts.
	const resolveClassArtifact = createClassArtifactResolver(
		createArtifactPinResolver({
			profileUrl: config.profileUrl.value,
			profileId: config.profileId,
			versionId: config.versionId,
			expectedSha256: config.artifactManifestSha256,
		}),
	);
	const wallet = new ObsidionWallet(pxe, node, await readNetworkId(node), {
		tokenImmutables: tokenImmutablesSource(l1, tuple),
		contractService: (node, pxe) =>
			new ContractService(
				new NodeContractServiceStorage(network),
				node,
				pxe,
				network,
				{
					source: "profile",
					config: config.snapshot,
					resolveClassArtifact,
					oxideEnvProfile: config.oxide,
				},
			),
	});
	return { pxe, wallet, resolveClassArtifact };
}

async function registrationEnv(rt: Runtime): Promise<OxideRegistrationEnv> {
	const claimFpc = rt.config.claimFpcAddress.value;
	if (!claimFpc)
		fail(
			"the config profile carries no claimFpc address, so nothing can sponsor this account's transactions",
		);
	return oxideEnvFromTuple(rt.tuple, {
		resolverOperator: (await resolverOperatorRecord(rt)).owner,
		l1ChainId: rt.config.l1ChainId,
		accountFactory: resolveOxideAccountFactory({ tuple: rt.tuple }),
		namePortalRecipient: claimFpc as Hex,
	});
}

/** Unlocks the keystore's account and keeps the account file on the address this rollup derives. */
async function unlock({
	config,
	wallet,
}: Pick<Runtime, "config" | "wallet">): Promise<{
	unlocked: UnlockedAccount;
	account: ObsidionAccount;
}> {
	const unlocked = await unlockAccount(config.home, config.dir);
	const account = await wallet.getObsidionAccountWallet(
		unlocked.masterSecret,
		providerFor(unlocked.authenticator),
		{ register: true },
	);
	const l2Address = account.getAddress().toString();
	const known = unlocked.file.identity;
	if (known?.l2Address && known.l2Address !== l2Address) {
		if (known.rollupVersion === config.rollupVersion)
			fail(
				`the account file says ${known.l2Address} but the keys derive ${l2Address}`,
				"the passkey or master secret changed; restore the original account file",
			);
		// The same keys derive another address on another rollup; the file follows this one.
		note(
			`note: on rollup ${config.rollupVersion} this account is ${l2Address}`,
		);
	}
	if (
		known?.l2Address !== l2Address ||
		known.rollupVersion !== config.rollupVersion
	)
		rememberIdentity(config.home, config.dir, {
			l2Address,
			rollupVersion: config.rollupVersion,
		});
	return { unlocked, account };
}

/** The account's token service, with no co-signer attached and its token contract loaded. */
async function openTokenService(rt: Runtime): Promise<TokenService> {
	const { account } = await rt.account();
	const service = await TokenService.create(rt.wallet, account);
	// `create` leaves the token contract loading in the background. Awaited here, a command that
	// ends early does not close the store under that load.
	await service.getTokenContract();
	return service;
}

export async function boot(opts: Flags = {}): Promise<Runtime> {
	const read = await bootReadOnly(opts);
	const { pxe, wallet, resolveClassArtifact } = await openWallet(read);
	const runtime: Runtime = {
		...read,
		pxe,
		wallet,
		contractService: wallet.contractService,
		storage: new FileStorageAdapter(storagePath(read.config)),
		broadcasterArtifact: (address) =>
			resolveInstanceArtifact(
				read.node,
				AztecAddress.fromStringUnsafe(address),
				getBroadcasterArtifact,
				resolveClassArtifact,
			),
		env: once(() => registrationEnv(runtime)),
		account: once(() => unlock(runtime)),
		teeSigner: once(() => connectTeeSigner(read)),
		tokenService: once(() => openTokenService(runtime)),
		signingTokenService: async () => {
			const service = await runtime.tokenService();
			service.setTeeSigner(await runtime.teeSigner());
			return service;
		},
		close: async () => {
			await pxe.stop?.();
		},
	};
	return runtime;
}
