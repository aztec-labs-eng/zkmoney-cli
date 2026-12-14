/**
 * What the wallet's own logging may put on the terminal: front-core's `logger` writes routine lines
 * to the console unless the CLI silences it, and its best-effort work reports a failure through
 * `console.warn` with the whole error.
 */
import { logger } from "./frontCore.ts";
import { note, warningLine } from "./output.ts";

const original = { ...logger };
const routine = ["log", "info", "debug", "warn"] as const;
let enabled = true;

export function setLoggingEnabled(on: boolean): void {
	enabled = on;
	for (const level of routine) logger[level] = on ? original[level] : () => {};
}

export const isLoggingEnabled = (): boolean => enabled;

/** Prints each console warning as one line on stderr. */
export function briefWarnings(): void {
	console.warn = (...args: unknown[]) => note(`note: ${warningLine(args)}`);
}
