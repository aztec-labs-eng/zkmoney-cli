/**
 * The hash a send reports once it reaches the node, through the wallet's `onTxHash`. A send that
 * throws after that may still land: `survived` asks the node, and only a failed receipt says no.
 * The operation a send runs under ends by the same rule.
 */
import type { AztecNode } from "@aztec-labs/aztec.js/node";
import { TxHash } from "@aztec-labs/stdlib/tx";
import { isFailedSubmission } from "../frontCore.ts";
import type { Runtime } from "./boot.ts";
import { stores } from "./stores.ts";

export interface Submission {
	/** Pass to the send as `onTxHash`. */
	onTxHash(txHash: string): Promise<void>;
	readonly txHash: string | undefined;
	survived(node: AztecNode): Promise<string | null>;
	stop(): Promise<void>;
}

export function trackSubmission(
	onSubmitted?: (txHash: string) => Promise<void>,
): Submission {
	let txHash: string | undefined;
	let saved: Promise<void> = Promise.resolve();
	return {
		async onTxHash(hash) {
			txHash = hash;
			saved = onSubmitted?.(hash) ?? Promise.resolve();
			await saved;
		},
		get txHash() {
			return txHash;
		},
		async survived(node) {
			if (!txHash) return null;
			const receipt = await node
				.getTxReceipt(TxHash.fromString(txHash))
				.catch(() => undefined);
			return receipt && isFailedSubmission(receipt) ? null : txHash;
		},
		async stop() {
			await saved.catch(() => {});
		},
	};
}

/**
 * What a send that threw leaves of its operation. Past the submit boundary the operation stays sent
 * for the chain to settle, and the hash in flight is returned; before it, the operation fails.
 */
export async function operationFailure(
	rt: Pick<Runtime, "node" | "storage">,
	operationId: string,
	submission: Pick<Submission, "survived">,
): Promise<{ inFlight: string } | undefined> {
	const inFlight = await submission.survived(rt.node);
	if (inFlight) return { inFlight };
	await stores(rt.storage)
		.operations.apply(operationId, { type: "failed", at: Date.now() })
		.catch(() => {});
	return undefined;
}

/** Settles the operation of a send that mined as `txHash`. */
export const settleOperation = (
	rt: Pick<Runtime, "storage">,
	operationId: string,
	txHash: string,
) =>
	stores(rt.storage)
		.operations.apply(operationId, { type: "settled", at: Date.now(), txHash })
		.catch(() => {});
