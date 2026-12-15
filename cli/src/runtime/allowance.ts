/**
 * The account's sponsored allowance on the registered rail: the ClaimFPC transactions it still holds,
 * the most a window gives, and when a spent window renews. Read off the account's subscription notes
 * in this PXE; nothing is sent.
 */
import {
	readClaimFpcAllowance,
	readClaimFpcSubscriptionNotes,
} from "@obsidion/sdk";
import {
	deriveAllowanceState,
	type SponsoredAllowanceState,
} from "../frontCore.ts";
import { when } from "../output.ts";
import type { Runtime } from "./boot.ts";
import { bigMax } from "./depositFacts.ts";
import { claimSponsorRail, RAIL_REGISTERED } from "./sponsor.ts";

/** What the account's sponsored allowance on the registered rail holds, as the read shows it. */
export interface Allowance {
	state: SponsoredAllowanceState;
	/** Sponsored transactions left, when the read can say. */
	left?: number;
	subscribed: boolean;
	/** The most one window gives. */
	maxTx: number;
	/** Seconds a window lasts before a spent allowance renews; 0 when it never renews. */
	refillPeriod: number;
	/** When the current window opened, seconds; absent before the first sponsored transaction. */
	refilledAt?: number;
}

/** The registered rail's allowance for this account, read off its subscription notes. */
export async function readAllowance(rt: Runtime): Promise<Allowance> {
	const { sponsor } = await claimSponsorRail(rt, RAIL_REGISTERED);
	const { account } = await rt.account();
	const args = [
		rt.wallet,
		sponsor.fpcAddress,
		sponsor.fpcArtifact,
		account.getAddress(),
		sponsor.railId,
	] as const;
	const read = await readClaimFpcAllowance(...args);
	const state = deriveAllowanceState(read);
	const notes = read.subscribed
		? await readClaimFpcSubscriptionNotes(...args).catch(() => [])
		: [];
	const refilledAt = notes.reduce((max, n) => bigMax(max, n.refilledAt), 0n);
	return {
		state,
		left: allowanceLeft(state),
		subscribed: read.subscribed,
		maxTx: read.maxTx,
		refillPeriod: read.refillPeriod,
		...(refilledAt > 0n ? { refilledAt: Number(refilledAt) } : {}),
	};
}

export function allowanceLeft(
	state: SponsoredAllowanceState,
): number | undefined {
	switch (state.kind) {
		case "available":
			return state.available;
		case "not-subscribed":
			return state.maxTx;
		case "does-not-renew":
			return 0;
		case "renewal-unknown":
			return undefined;
	}
}

/** Plain words for an allowance, for the output. */
export function allowanceLine(state: SponsoredAllowanceState): string {
	switch (state.kind) {
		case "available": {
			const plural = state.available === 1 ? "" : "s";
			const window = state.renews ? " in this window" : "";
			return `${state.available} sponsored transaction${plural} left${window}`;
		}
		case "not-subscribed":
			return `${state.maxTx}, opens on the first sponsored transaction`;
		case "renewal-unknown":
			return `none stored; renews to ${state.maxTx} on the next sponsored transaction`;
		case "does-not-renew":
			return "none left, and the allowance does not renew";
	}
}

function span(seconds: number): string {
	if (seconds % 86_400 === 0)
		return `${seconds / 86_400} day${seconds === 86_400 ? "" : "s"}`;
	return seconds % 3_600 === 0 ? `${seconds / 3_600} h` : `${seconds} s`;
}

/**
 * When a spent window renews. The ClaimFPC refills on the first sponsored transaction that finds the
 * uses run out once the period since the window opened has passed; until the uses run out, nothing
 * renews.
 */
export function refillLine(allowance: Allowance): string {
	if (allowance.refillPeriod === 0)
		return "never: this allowance is the only one";
	const per = `back to ${allowance.maxTx}, every ${span(allowance.refillPeriod)}`;
	if (allowance.refilledAt === undefined) return per;
	const due = (allowance.refilledAt + allowance.refillPeriod) * 1000;
	return `${per}; once the uses run out, the first sponsored transaction after ${when(due)} renews it`;
}

/** The lines `account allowance` prints. */
export function allowanceFields(
	allowance: Allowance,
): [string, string | undefined][] {
	return [
		["Sponsored uses", allowanceLine(allowance.state)],
		["Most per window", String(allowance.maxTx)],
		["Subscribed", allowance.subscribed ? "yes" : "not yet"],
		["Refills", refillLine(allowance)],
	];
}
