/**
 * Where the CLI's settings come from, in order: a command flag, an environment variable, the chosen
 * profile's settings file, the home's settings file, then the profile's config document (which
 * carries the node, L1 RPC, account service and oxide manifest for that deployment). The home's file
 * names the profile in use; each profile's file holds what differs per deployment, such as the
 * node's API key. Every resolved value remembers its source so `config show` can say why the CLI
 * points where it points.
 */
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type ConfigProfile,
	fetchConfigProfile,
	pinnedProfileUrl,
	resolveVersion,
	toContractServiceConfig,
} from "@obsidion/config-client";
import { WEB_PASSKEY_RP_IDS } from "@obsidion/core/constants";
import type {
	ContractServiceConfig,
	OxideEnvProfile,
} from "@obsidion/core/types";
import { z } from "zod";
import { fail } from "./output.ts";

/**
 * The profiles the CLI knows by name: where each one's document is published, the network it runs
 * on, and the passkey relying party of its web wallet. Staging is a second deployment on mainnet;
 * dev is the testnet one. A profile's account, store and settings live under the home in a
 * directory of the profile's name.
 */
export const PROFILES: Record<
	string,
	{ url: string; network: string; rpId: string }
> = {
	mainnet: {
		url: "https://cdn.zk.money/profiles/v6/current.json",
		network: "mainnet",
		rpId: WEB_PASSKEY_RP_IDS.production,
	},
	staging: {
		url: "https://cdn.staging.zk.money/profiles/v6/current.json",
		network: "mainnet",
		rpId: WEB_PASSKEY_RP_IDS.staging,
	},
	dev: {
		url: "https://cdn.dev.zk.money/profiles/v6/current.json",
		network: "testnet",
		rpId: WEB_PASSKEY_RP_IDS.dev,
	},
	sandbox: {
		url: "http://localhost:8083/profiles/sandbox.json",
		network: "sandbox",
		rpId: WEB_PASSKEY_RP_IDS.local,
	},
};

/**
 * Names that select no profile, each with the profiles that replace it and the L1 chain each of
 * those runs on.
 */
const RETIRED_PROFILES: Record<string, Record<string, string>> = {
	testnet: { dev: "Sepolia", staging: "mainnet" },
};

/** The settings a user may pin in the file. Anything unset falls through to the profile. */
export const settingsSchema = z
	.object({
		profile: z.string().optional(),
		profileUrl: z.string().url().optional(),
		node: z
			.object({
				url: z.string().url().optional(),
				apiKey: z.string().optional(),
			})
			.optional(),
		l1: z.object({ rpc: z.string().url().optional() }).optional(),
		accountService: z.object({ url: z.string().url().optional() }).optional(),
		addresses: z
			.object({
				registry: z.string().optional(),
				portal: z.string().optional(),
				token: z.string().optional(),
				claimFpc: z.string().optional(),
				acrossBridgeEscrowFactory: z.string().optional(),
				cctpBridgeEscrowFactory: z.string().optional(),
			})
			.optional(),
		defaults: z
			.object({
				asset: z.enum(["DAI", "USDC", "USDT"]).optional(),
				withdrawAsset: z.enum(["DAI", "USDC", "USDT", "ETH"]).optional(),
			})
			.optional(),
	})
	.strict();
export type Settings = z.infer<typeof settingsSchema>;

export const SETTING_KEYS = [
	"profile",
	"profileUrl",
	"node.url",
	"node.apiKey",
	"l1.rpc",
	"accountService.url",
	"addresses.registry",
	"addresses.portal",
	"addresses.token",
	"addresses.claimFpc",
	"addresses.acrossBridgeEscrowFactory",
	"addresses.cctpBridgeEscrowFactory",
	"defaults.asset",
	"defaults.withdrawAsset",
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

const ENV_BY_KEY: Record<SettingKey, string> = {
	profile: "ZKMONEY_PROFILE",
	profileUrl: "ZKMONEY_PROFILE_URL",
	"node.url": "ZKMONEY_NODE_URL",
	"node.apiKey": "ZKMONEY_NODE_API_KEY",
	"l1.rpc": "ZKMONEY_L1_RPC",
	"accountService.url": "ZKMONEY_ACCOUNT_SERVICE_URL",
	"addresses.registry": "ZKMONEY_REGISTRY",
	"addresses.portal": "ZKMONEY_PORTAL",
	"addresses.token": "ZKMONEY_TOKEN",
	"addresses.claimFpc": "ZKMONEY_CLAIM_FPC",
	"addresses.acrossBridgeEscrowFactory": "ZKMONEY_ACROSS_BRIDGE_ESCROW_FACTORY",
	"addresses.cctpBridgeEscrowFactory": "ZKMONEY_CCTP_BRIDGE_ESCROW_FACTORY",
	"defaults.asset": "ZKMONEY_ASSET",
	"defaults.withdrawAsset": "ZKMONEY_WITHDRAW_ASSET",
};

export function defaultHome(): string {
	const fromEnv = process.env.ZKMONEY_HOME;
	if (fromEnv) return fromEnv;
	const home = process.env.HOME ?? process.env.USERPROFILE;
	if (!home)
		throw new Error(
			"HOME is not set, so there is nowhere to keep the wallet; set ZKMONEY_HOME",
		);
	return join(home, ".zkmoney");
}

/** The home's settings file, or with `dir` that profile directory's own. */
export const settingsPath = (home: string, dir?: string) =>
	dir ? join(home, dir, "config.json") : join(home, "config.json");

export function readSettingsFile(path: string): Settings {
	if (!existsSync(path)) return {};
	const parsed = settingsSchema.safeParse(
		JSON.parse(readFileSync(path, "utf8")),
	);
	if (!parsed.success) {
		throw new Error(
			`${path} is not a valid settings file: ${parsed.error.issues[0]?.message}`,
		);
	}
	return parsed.data;
}

export function writeSettingsFile(path: string, settings: Settings): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
	renameSync(tmp, path);
}

/**
 * The profile in force and where it is set: the flag, then ZKMONEY_PROFILE, then the home's
 * settings file.
 */
function profileInForce(home: string, flag?: string): Resolved<string> {
	return (
		pick("profile", flag, readSettingsFile(settingsPath(home))) ?? {
			value: "mainnet",
			source: "default",
		}
	);
}

/** The name of the profile in force. */
export const profileOf = (home: string, flag?: string): string =>
	profileInForce(home, flag).value;

/** The network a profile runs on. */
export const networkOf = (profile: string) =>
	PROFILES[profile]?.network ?? profile;

/** The relying party of a profile's web wallet, so a security-key account is shared with it. */
export const rpIdOf = (profile: string): string =>
	PROFILES[profile]?.rpId ?? WEB_PASSKEY_RP_IDS.local;

/** A profile directory's settings over the home's, which apply to every profile. */
export function readSettings(home: string, dir: string): Settings {
	const own = readSettingsFile(settingsPath(home, dir));
	let merged = readSettingsFile(settingsPath(home));
	for (const key of SETTING_KEYS) {
		const value = getSetting(own, key);
		if (value !== undefined) merged = setSetting(merged, key, value);
	}
	return merged;
}

export function getSetting(
	settings: Settings,
	key: SettingKey,
): string | undefined {
	const [head, tail] = key.split(".") as [keyof Settings, string | undefined];
	const value = settings[head];
	if (tail === undefined) return value as string | undefined;
	return (value as Record<string, string> | undefined)?.[tail];
}

export function setSetting(
	settings: Settings,
	key: SettingKey,
	value: string | undefined,
): Settings {
	const next: Record<string, unknown> = { ...settings };
	const [head, tail] = key.split(".") as [string, string | undefined];
	if (tail === undefined) {
		if (value === undefined) delete next[head];
		else next[head] = value;
	} else {
		const group = {
			...((next[head] as Record<string, unknown> | undefined) ?? {}),
		};
		if (value === undefined) delete group[tail];
		else group[tail] = value;
		if (Object.keys(group).length) next[head] = group;
		else delete next[head];
	}
	const parsed = settingsSchema.safeParse(next);
	if (!parsed.success)
		throw new Error(`${key}: ${parsed.error.issues[0]?.message}`);
	return parsed.data;
}

export type Source = "flag" | "env" | "file" | "profile" | "default";
export interface Resolved<T> {
	value: T;
	source: Source;
}

export interface Flags {
	home?: string;
	profile?: string;
	profileUrl?: string;
	nodeUrl?: string;
	l1Rpc?: string;
}

export interface CliConfig {
	home: string;
	network: string;
	/** Where under `home` this profile's account and settings live: the profile's name. */
	dir: string;
	/** The rollup the profile is scoped to; another rollup derives other addresses for the same keys. */
	rollupVersion: string;
	/** Where under `home` this rollup's PXE and records live: a new rollup starts them afresh. */
	rollupDir: string;
	profileId: string;
	/** The profile version in force, and the pin of its reviewed contract artifacts. */
	versionId: string;
	artifactManifestSha256: string | undefined;
	profileUrl: Resolved<string>;
	nodeUrl: Resolved<string>;
	nodeApiKey: string | undefined;
	l1RpcUrl: Resolved<string>;
	l1ChainId: number;
	accountServiceUrl: Resolved<string | undefined>;
	/** The deployment's web wallet, where its payment links open. */
	walletUrl: string;
	snapshot: ContractServiceConfig;
	oxide: OxideEnvProfile;
	claimFpcAddress: Resolved<string | undefined>;
	/** The bridge escrow factories set here; each overrides the manifest's. */
	bridgeEscrowFactories: { across?: Resolved<string>; cctp?: Resolved<string> };
	addressOverrides: { registry?: string; portal?: string; token?: string };
	defaults: { asset: string; withdrawAsset: string };
	settings: Settings;
	profile: ConfigProfile;
}

function pick(
	key: SettingKey,
	flag: string | undefined,
	settings: Settings,
): { value: string; source: Source } | undefined {
	if (flag) return { value: flag, source: "flag" };
	const env = process.env[ENV_BY_KEY[key]];
	if (env) return { value: env, source: "env" };
	const file = getSetting(settings, key);
	if (file) return { value: file, source: "file" };
	return undefined;
}

/** `text` as one word of a shell command. */
const shellWord = (text: string): string =>
	/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;

/**
 * Refuses the profile `flags` select when its name is retired, saying which profiles replace it and
 * how to name one where the retired name is set. A retired name with a `profileUrl` of its own is a
 * custom profile and passes.
 */
export function refuseRetired(flags: Flags): void {
	const home = flags.home ?? defaultHome();
	const { value: profile, source } = profileInForce(home, flags.profile);
	const replacements = RETIRED_PROFILES[profile];
	if (!replacements) return;
	if (pick("profileUrl", flags.profileUrl, readSettings(home, profile))) return;
	const choices = (prefix: string) =>
		Object.entries(replacements)
			.map(([name, chain]) => `\`${prefix}${name}\` (${chain})`)
			.join(" or ");
	// The command repeats a home that --home named, or it would act on the default home.
	const zkmoney = flags.home
		? `zkmoney --home ${shellWord(flags.home)}`
		: "zkmoney";
	const change: Partial<Record<Source, string>> = {
		flag: `pass ${choices("--profile ")}`,
		env: `set ${ENV_BY_KEY.profile} to ${choices("")}`,
	};
	fail(
		`the "${profile}" profile is retired`,
		`${change[source] ?? `run ${choices(`${zkmoney} config set profile `)}`}; the files under ${join(home, profile)} stay where they are`,
	);
}

/**
 * Resolve everything a command needs. The profile is fetched once per call; commands that only
 * touch local state (`config`, `account show`) use `readSettings` directly and never fetch.
 */
export async function loadConfig(
	flags: Flags = {},
	fetchImpl?: typeof fetch,
): Promise<CliConfig> {
	const home = flags.home ?? defaultHome();
	const profileName = profileOf(home, flags.profile);
	refuseRetired(flags);
	const network = networkOf(profileName);
	const dir = profileName;
	const settings = readSettings(home, dir);
	const profileUrl =
		pick("profileUrl", flags.profileUrl, settings) ??
		(PROFILES[profileName]
			? { value: PROFILES[profileName].url, source: "default" as const }
			: undefined);
	if (!profileUrl) {
		throw new Error(
			`no config profile is known for "${profileName}"; set profileUrl to its profile document`,
		);
	}
	const versionId = process.env.ZKMONEY_PROFILE_VERSION;
	const profile = await fetchConfigProfile(
		pinnedProfileUrl(profileUrl.value, versionId),
		{
			fetchImpl,
		},
	);
	if (profile.network !== network) {
		throw new Error(
			`profile at ${profileUrl.value} is for "${profile.network}", not "${network}"`,
		);
	}
	const { version, versionId: resolvedVersionId } = resolveVersion(
		profile,
		versionId,
	);
	const snapshot = toContractServiceConfig(profile, versionId);
	const nodeUrl = pick("node.url", flags.nodeUrl, settings) ?? {
		value: version.nodeUrl,
		source: "profile" as const,
	};
	const l1RpcUrl = pick("l1.rpc", flags.l1Rpc, settings) ?? {
		value: version.l1RpcUrl,
		source: "profile" as const,
	};
	const accountServiceUrl =
		pick("accountService.url", undefined, settings) ??
		({ value: version.accountServiceUrl, source: "profile" } as Resolved<
			string | undefined
		>);
	const claimFpcOverride = pick("addresses.claimFpc", undefined, settings);
	const claimFpcAddress: Resolved<string | undefined> = claimFpcOverride ?? {
		value: snapshot.contracts.claimFpc?.address,
		source: "profile",
	};
	return {
		home,
		network,
		dir,
		rollupVersion: profile.shared.rollupVersion,
		rollupDir: join(dir, `rollup-${profile.shared.rollupVersion}`),
		profileId: profile.profileId,
		versionId: resolvedVersionId,
		artifactManifestSha256: version.artifactManifestSha256,
		profileUrl,
		nodeUrl,
		nodeApiKey: pick("node.apiKey", undefined, settings)?.value,
		l1RpcUrl,
		l1ChainId: profile.shared.l1ChainId,
		accountServiceUrl,
		walletUrl: version.paylinkDomain,
		snapshot,
		oxide: version.oxide,
		claimFpcAddress,
		bridgeEscrowFactories: {
			across: pick("addresses.acrossBridgeEscrowFactory", undefined, settings),
			cctp: pick("addresses.cctpBridgeEscrowFactory", undefined, settings),
		},
		addressOverrides: {
			registry: pick("addresses.registry", undefined, settings)?.value,
			portal: pick("addresses.portal", undefined, settings)?.value,
			token: pick("addresses.token", undefined, settings)?.value,
		},
		defaults: {
			asset: pick("defaults.asset", undefined, settings)?.value ?? "DAI",
			withdrawAsset:
				pick("defaults.withdrawAsset", undefined, settings)?.value ?? "DAI",
		},
		settings,
		profile,
	};
}

/** Every setting with the value in force and where it came from, for `config show`. */
export function describeSettings(
	settings: Settings,
	profileFlag?: string,
): { key: SettingKey; value: string | undefined; source: Source }[] {
	return SETTING_KEYS.map((key) => {
		if (key === "profile" && profileFlag)
			return { key, value: profileFlag, source: "flag" };
		const env = process.env[ENV_BY_KEY[key]];
		if (env) return { key, value: env, source: "env" };
		const file = getSetting(settings, key);
		if (file) return { key, value: file, source: "file" };
		return { key, value: undefined, source: "profile" };
	});
}

export const envVarFor = (key: SettingKey) => ENV_BY_KEY[key];
