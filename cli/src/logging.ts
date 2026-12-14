/** Gates front-core's routine logs: its `logger` writes to the console unless the CLI silences it. */
import { logger } from "./frontCore.ts";

const original = { ...logger };
const routine = ["log", "info", "debug", "warn"] as const;
let enabled = true;

export function setLoggingEnabled(on: boolean): void {
	enabled = on;
	for (const level of routine) logger[level] = on ? original[level] : () => {};
}

export const isLoggingEnabled = (): boolean => enabled;
