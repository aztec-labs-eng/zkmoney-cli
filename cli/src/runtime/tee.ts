/** The attested co-signer for oxide-token batches. */
import type { RegisteredTeeSigner } from "@obsidion/sdk";
import type { Hex } from "viem";
import { fleetSignerConnector } from "../frontCore.ts";
import { errorMessage, fail } from "../output.ts";
import type { Runtime } from "./boot.ts";

/**
 * Connects the signer for the enclave and portal the manifest names. It fails when the enclave
 * cannot be reached or the portal's `TeeRegistry` does not register it.
 */
export async function connectTeeSigner(
	rt: Pick<Runtime, "config" | "l1Chain" | "tuple">,
): Promise<RegisteredTeeSigner> {
	const connect = fleetSignerConnector(rt.config.l1RpcUrl.value, rt.l1Chain);
	try {
		return await connect(rt.tuple.enclaveUrl, rt.tuple.portal as Hex);
	} catch (err) {
		fail(
			`the attested co-signer is not reachable, so no token batch can be attested: ${errorMessage(err)}`,
			"check the enclave URL in the oxide manifest and your connection",
		);
	}
}
