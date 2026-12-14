import { Command } from "commander";
import {
	defaultHome,
	describeSettings,
	dirOf,
	envVarFor,
	getSetting,
	profileOf,
	readSettings,
	readSettingsFile,
	SETTING_KEYS,
	type SettingKey,
	setSetting,
	settingsPath,
	writeSettingsFile,
} from "../config.ts";
import { fail, print, table } from "../output.ts";
import { flagsOf } from "./shared.ts";

const isKey = (key: string): key is SettingKey =>
	(SETTING_KEYS as readonly string[]).includes(key);

/** The home, profile and profile directory a config command acts on. */
function target(cmd: Command) {
	const opts = flagsOf(cmd);
	const home = opts.home ?? defaultHome();
	const profile = profileOf(home, opts.profile);
	return { home, profile, dir: dirOf(profile), profileFlag: opts.profile };
}

type Described = ReturnType<typeof describeSettings>[number];

/** The value in force as `config show` prints it: a key never, an unset one by where it falls to. */
function shownValue({ key, value }: Described): string {
	if (key === "node.apiKey" && value) return "set";
	return value ?? (key === "profile" ? "mainnet" : "from profile");
}

function shownSource({ key, value, source }: Described): string {
	switch (source) {
		case "flag":
			return "flag --profile";
		case "env":
			return `env ${envVarFor(key)}`;
		case "file":
			return "config file";
		default:
			return key === "profile" && !value ? "default" : "profile";
	}
}

function show(_opts: unknown, cmd: Command): void {
	const { home, dir, profileFlag } = target(cmd);
	const rows = describeSettings(readSettings(home, dir), profileFlag).map(
		(setting) => [setting.key, shownValue(setting), shownSource(setting)],
	);
	print(table(rows, ["setting", "value", "source"]));
	print(
		`\nFiles: ${settingsPath(home)} (profile), ${settingsPath(home, dir)} (${dir})`,
	);
}

function requireKey(key: string): asserts key is SettingKey {
	if (!isKey(key))
		fail(`unknown setting "${key}"`, `one of: ${SETTING_KEYS.join(", ")}`);
}

function set(key: string, value: string, _opts: unknown, cmd: Command): void {
	requireKey(key);
	const { home, dir } = target(cmd);
	const path = key === "profile" ? settingsPath(home) : settingsPath(home, dir);
	writeSettingsFile(path, setSetting(readSettingsFile(path), key, value));
	print(
		`${key} = ${key === "node.apiKey" ? "(set)" : value}${
			key === "profile" ? "" : ` for ${dir}`
		}`,
	);
}

function unset(key: string, _opts: unknown, cmd: Command): void {
	requireKey(key);
	const { home, dir } = target(cmd);
	// A value in the home's file reaches every profile, so clearing it for one clears it there too.
	const paths =
		key === "profile"
			? [settingsPath(home)]
			: [settingsPath(home, dir), settingsPath(home)];
	for (const path of paths) {
		const settings = readSettingsFile(path);
		if (getSetting(settings, key) !== undefined)
			writeSettingsFile(path, setSetting(settings, key, undefined));
	}
	print(`${key} cleared${key === "profile" ? "" : ` for ${dir}`}`);
}

export function configCommand(): Command {
	const cmd = new Command("config").description(
		"settings: the profile in use, and per profile the node, L1 RPC, addresses, defaults",
	);

	cmd
		.command("show")
		.description("every setting, the value in force, and where it comes from")
		.action(show);

	cmd
		.command("set <key> <value>")
		.description(
			"pin a setting: profile for the home, anything else for the current profile",
		)
		.action(set);

	cmd
		.command("unset <key>")
		.description("remove a pinned setting so the profile's value applies again")
		.action(unset);

	return cmd;
}
