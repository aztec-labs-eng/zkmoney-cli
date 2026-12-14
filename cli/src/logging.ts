/**
 * What the wallet's own logging may put on the terminal: front-core's `logger` writes routine lines
 * to the console, and its best-effort work reports a failure through `console.warn` with the whole
 * error.
 */
import { logger } from "./frontCore.ts";
import { note, warningLine } from "./output.ts";

const routine = ["log", "info", "debug", "warn"] as const;

/** Silences the routine lines and prints each console warning as one line on stderr. */
export function quietWallet(): void {
	for (const level of routine) logger[level] = () => {};
	console.warn = (...args: unknown[]) => note(`note: ${warningLine(args)}`);
}
