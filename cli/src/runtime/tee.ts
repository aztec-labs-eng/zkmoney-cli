/** The attested co-signer for oxide-token batches, connected once per process. */
import type { RegisteredTeeSigner } from "@obsidion/sdk";
import type { Hex } from "viem";
import { fleetSignerConnector } from "../frontCore.ts";
import { errorMessage, fail } from "../output.ts";
import type { Runtime } from "./boot.ts";

type TeeRuntime = Pick<Runtime, "config" | "l1Chain" | "tuple">;

const signers = new WeakMap<TeeRuntime, Promise<RegisteredTeeSigner>>();

/**
 * The signer for the enclave and portal the manifest names. It rejects when the enclave cannot be
 * reached or the portal's `TeeRegistry` does not register it; a rejection is not kept, so a later
 * call connects afresh.
 */
export function teeSigner(rt: TeeRuntime): Promise<RegisteredTeeSigner> {
	let signer = signers.get(rt);
	if (!signer) {
		const connect = fleetSignerConnector(rt.config.l1RpcUrl.value, rt.l1Chain);
		signer = connect(rt.tuple.enclaveUrl, rt.tuple.portal as Hex);
		signers.set(rt, signer);
		signer.catch(() => signers.delete(rt));
	}
	return signer;
}

export async function requireTeeSigner(
	rt: TeeRuntime,
): Promise<RegisteredTeeSigner> {
	return teeSigner(rt).catch((err: unknown) =>
		fail(
			`the attested co-signer is not reachable, so no token batch can be attested: ${errorMessage(err)}`,
			"check the enclave URL in the oxide manifest and your connection",
		),
	);
}
