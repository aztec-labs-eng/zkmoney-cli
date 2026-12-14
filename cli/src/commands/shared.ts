/** What every command file needs from the program around it: the global flags and a booted runtime. */
import type { Command } from "commander";
import { defaultHome, type Flags, loadConfig, profileOf } from "../config.ts";
import { boot, type Runtime, storagePath } from "../runtime/boot.ts";
import { FileStorageAdapter } from "../storage.ts";

/** The global flags as a subcommand sees them. */
export const flagsOf = (cmd: Command): Flags => cmd.optsWithGlobals<Flags>();

/** The home and the profile a command acts on, found without fetching the profile's document. */
export function profileTarget(cmd: Command) {
	const flags = flagsOf(cmd);
	const home = flags.home ?? defaultHome();
	return { home, profile: profileOf(home, flags.profile), flags };
}

/** Boots the runtime for `cmd`, runs `run`, and closes the runtime whatever `run` does. */
export async function withRuntime<T>(
	cmd: Command,
	run: (rt: Runtime) => Promise<T>,
): Promise<T> {
	const rt = await boot(flagsOf(cmd));
	try {
		return await run(rt);
	} finally {
		await rt.close();
	}
}

/** The account's file store and the config it was found with, without a PXE. */
export async function openStorage(cmd: Command) {
	const config = await loadConfig(flagsOf(cmd));
	return { config, storage: new FileStorageAdapter(storagePath(config)) };
}

/** How long a waiting command sleeps between checks: the flag's seconds, five at the least. */
export const pollMs = (seconds: string): number =>
	Math.max(5, Number(seconds)) * 1000;
