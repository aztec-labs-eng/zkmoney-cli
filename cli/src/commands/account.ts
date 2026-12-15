import { Command } from "commander";
import { networkOf, refuseRetired, rpIdOf } from "../config.ts";
import { listFido2Devices } from "../keystore/fido2.ts";
import {
	type AccountFile,
	accountPath,
	createAccountFile,
	readAccountFile,
	rememberIdentity,
} from "../keystore/keystore.ts";
import { fail, fields, print, shortenIf } from "../output.ts";
import { allowanceFields, readAllowance } from "../runtime/allowance.ts";
import { readIdentity } from "../runtime/identity.ts";
import { profileTarget, withRuntime } from "./shared.ts";

/** `--key` as the keystore takes it; anything but the two named kinds lets it pick. */
function keyKind(flag: string): "fido2" | "software" | "auto" {
	if (flag === "security-key") return "fido2";
	return flag === "file" ? "software" : "auto";
}

async function init(
	opts: { key: string; name: string },
	cmd: Command,
): Promise<void> {
	const { home, profile, flags } = profileTarget(cmd);
	refuseRetired(flags);
	if (readAccountFile(home, profile))
		fail(
			`an account already exists at ${accountPath(home, profile)}`,
			"move it aside to start a new one",
		);
	const { file, chosen, reason } = await createAccountFile({
		home,
		dir: profile,
		rpId: rpIdOf(profile),
		kind: keyKind(opts.key),
		userName: opts.name,
	});
	print(
		fields([
			["Passkey", chosen === "fido2" ? "security key" : "key file"],
			["Why", reason],
			["Relying party", file.rpId],
			["Saved to", accountPath(home, profile)],
		]),
	);
	print(
		"\nNext: fund a tag with `zkmoney register <tag>`, or just receive with `zkmoney deposits create`.",
	);
}

/** Where the passkey lives, and for a security key whether one is plugged in. */
async function passkeyLine(file: AccountFile): Promise<string> {
	if (file.kind !== "fido2") return "key file";
	const [device] = await listFido2Devices();
	return `security key (${device?.label ?? "not plugged in"})`;
}

function sealedLine(file: AccountFile): string | undefined {
	if (file.kind !== "software") return undefined;
	return file.software?.sealed ? "yes, with ZKMONEY_PASSPHRASE" : "no";
}

async function show(opts: { full?: boolean }, cmd: Command): Promise<void> {
	const { home, profile, flags } = profileTarget(cmd);
	refuseRetired(flags);
	const file = readAccountFile(home, profile);
	if (!file)
		fail(`no account for ${profile} yet`, "run `zkmoney account init`");
	const identity = file.identity;
	print(
		fields([
			["Network", networkOf(profile)],
			["Passkey", await passkeyLine(file)],
			["Sealed", sealedLine(file)],
			["Tag", identity?.tag ? `@${identity.tag}` : "none yet"],
			[
				"L2 address",
				shortenIf(identity?.l2Address, opts.full) ?? "derived on first use",
			],
			["L1 account", shortenIf(identity?.l1Account, opts.full)],
			["Created", new Date(file.createdAt).toLocaleString()],
			["File", accountPath(home, profile)],
		]),
	);
}

async function sync(_opts: unknown, cmd: Command): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		const identity = await readIdentity(rt);
		rememberIdentity(rt.config.home, rt.config.dir, {
			...identity,
			rollupVersion: rt.config.rollupVersion,
		});
		print(
			fields([
				["L2 address", identity.l2Address],
				["L1 account", identity.l1Account],
				["Tag", identity.tag ? `@${identity.tag}` : "not registered"],
			]),
		);
	});
}

async function allowance(_opts: unknown, cmd: Command): Promise<void> {
	await withRuntime(cmd, async (rt) => {
		print(fields(allowanceFields(await readAllowance(rt))));
	});
}

export function accountCommand(): Command {
	const cmd = new Command("account").description(
		"the CLI's own account: create it, show it",
	);

	cmd
		.command("init")
		.description(
			"create the account's passkey: a plugged-in security key when there is one, else a key file",
		)
		.option("--key <kind>", "security-key | file | auto", "auto")
		.option(
			"--name <name>",
			"what a browser's passkey picker shows for a security-key credential",
			"zk.money CLI",
		)
		.action(init);

	cmd
		.command("show")
		.description("the account's addresses and passkey")
		.option("--full", "print full addresses")
		.action(show);

	cmd
		.command("sync")
		.description(
			"derive the account's addresses and look up its tag on the registry",
		)
		.action(sync);

	cmd
		.command("allowance")
		.description(
			"the account's sponsored transactions on the registered rail: left, most per window, when they refill; sends nothing",
		)
		.action(allowance);

	return cmd;
}
