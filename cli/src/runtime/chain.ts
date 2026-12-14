/**
 * The chain reads the web wallet's page caches, over the CLI's store file: the resolver operators
 * a deployment's registry recorded, rescanned from where the last scan stopped.
 */
import { createPace } from "@obsidion/core/cadence";
import type { PublicClient } from "viem";
import {
	deploymentScans,
	memoryStore,
	queries,
	type DeploymentScans,
} from "../frontCore.ts";
import type { FileStorageAdapter } from "../storage.ts";

const scans = new WeakMap<FileStorageAdapter, DeploymentScans>();

export function chainScans(
	storage: FileStorageAdapter,
	l1: PublicClient,
): DeploymentScans {
	let held = scans.get(storage);
	if (!held) {
		const query = queries({
			pace: createPace(),
			visible: memoryStore(true),
			now: () => Date.now(),
		});
		held = deploymentScans(query, () => l1, storage.db().scoped("chain/"));
		scans.set(storage, held);
	}
	return held;
}
