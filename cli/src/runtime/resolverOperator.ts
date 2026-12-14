/**
 * The resolver operator a deployment's SIPAs route through: the manifest's operator, once the
 * account metadata registry's record of it serves the manifest's forwarding table. The selection
 * the web wallet's signup and SIPA discovery make.
 */
import type { SipaResolverOperatorRecord } from "@obsidion/sdk";
import { fetchSignupResolverRecord } from "../frontCore.ts";
import type { Runtime } from "./boot.ts";
import { chainScans } from "./chain.ts";

const records = new Map<Runtime, Promise<SipaResolverOperatorRecord>>();

export function resolverOperatorRecord(
	rt: Runtime,
): Promise<SipaResolverOperatorRecord> {
	let pending = records.get(rt);
	if (!pending) {
		pending = fetchSignupResolverRecord(
			chainScans(rt.storage, rt.l1),
			rt.tuple,
		).catch((err) => {
			records.delete(rt);
			throw err;
		});
		records.set(rt, pending);
	}
	return pending;
}
