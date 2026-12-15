import { Fr } from "@aztec-labs/aztec.js/fields";
import {
	DEFAULT_CONTRACTS,
	PAYLINK_CANCEL_MARGIN_SECONDS,
} from "@obsidion/core/constants";
import { encodePaylinkInline } from "@obsidion/sdk";
import { describe, expect, it } from "vitest";
import { allowanceCovers, type PaylinkRecord } from "../src/frontCore.ts";
import { allowanceLine } from "../src/runtime/allowance.ts";
import {
	creatorAction,
	isEmailLink,
	linkUrl,
	parseLink,
	usesAfter,
	walletOrigin,
} from "../src/runtime/paylink.ts";

const fragment = encodePaylinkInline({
	paylinkType: DEFAULT_CONTRACTS.paylinkDirect,
	secret: Fr.random(),
	fallbackKeyHash: Fr.random(),
	classId: Fr.random(),
	chainId: 1,
	rollupVersion: 7,
});

describe("walletOrigin", () => {
	const staging = { walletUrl: "https://wallet.staging.zk.money" };

	it("picks the deployment's web wallet, or the override", () => {
		expect(walletOrigin(staging, {})).toBe("https://wallet.staging.zk.money");
		expect(walletOrigin({ walletUrl: "http://localhost:5173/" }, {})).toBe(
			"http://localhost:5173",
		);
		expect(
			walletOrigin(staging, { ZKMONEY_WALLET_URL: "https://my.wallet/" }),
		).toBe("https://my.wallet");
		expect(walletOrigin(staging, { ZKMONEY_WALLET_URL: "" })).toBe(
			"https://wallet.staging.zk.money",
		);
	});

	it("puts a link on the wallet's link page", () => {
		expect(linkUrl(staging, "abc")).toBe(
			"https://wallet.staging.zk.money/link#abc",
		);
	});
});

describe("parseLink", () => {
	it("takes a full link from any host or the bare fragment", () => {
		const fromUrl = parseLink(`https://elsewhere.example/link#${fragment}`);
		const bare = parseLink(fragment);
		expect(fromUrl.fragment).toBe(fragment);
		expect(bare.params.chainId).toBe(1);
		expect(bare.params.rollupVersion).toBe(7);
		expect(isEmailLink(bare.params)).toBe(false);
	});

	it("refuses text that is not a link", () => {
		expect(() => parseLink("hello")).toThrow(/not a payment link/);
		expect(() => parseLink("https://wallet.zk.money/link#")).toThrow(
			/not a payment link/,
		);
	});
});

describe("creatorAction", () => {
	const now = 1_000_000;
	const row: PaylinkRecord = {
		id: "0x0",
		amountAtomic: 1n,
		flavor: "direct",
		timestamp: 0,
		txHash: "0x1",
		paylink: "https://wallet.zk.money/link#x",
		fallbackSecret: "0x2",
		payToEmailSecret: "0x3",
		fromClaimable: now - 100,
		untilClaimable: now + 3_600,
		refundableUntil: now + 3_600,
	};
	const margin = Number(PAYLINK_CANCEL_MARGIN_SECONDS);

	it("offers cancel while a refund can still land inside the window", () => {
		expect(creatorAction(row, now, "awaitingClaim")).toBe("cancel");
		expect(
			creatorAction(row, now + 3_600 - margin, "awaitingClaim"),
		).toBeUndefined();
	});

	it("offers reclaim once the link expired, and nothing once spent", () => {
		expect(creatorAction(row, now + 3_601, "expired")).toBe("reclaim");
		expect(
			creatorAction({ ...row, isClaimed: true }, now, "claimed"),
		).toBeUndefined();
		expect(
			creatorAction({ ...row, isRefunded: true }, now, "refunded"),
		).toBeUndefined();
	});

	it("offers nothing without the refund material", () => {
		expect(
			creatorAction({ ...row, paylink: undefined }, now, "awaitingClaim"),
		).toBeUndefined();
		expect(creatorAction(row, now, "awaitingClaim", "failed")).toBeUndefined();
	});
});

describe("vouchers", () => {
	const notSubscribed = {
		kind: "not-subscribed",
		maxTx: 100,
		renews: true,
	} as const;
	it("counts a creator not yet subscribed as holding the whole allowance, as the web wallet does", () => {
		expect(allowanceCovers(notSubscribed, 2)).toBe(true);
		expect(usesAfter({ state: notSubscribed, left: 100 }, true)).toBe(98);
		expect(allowanceLine(notSubscribed)).toBe(
			"100, opens on the first sponsored transaction",
		);
	});

	it("spends one use for the link and one for its voucher", () => {
		const state = { kind: "available", available: 3, renews: true } as const;
		expect(usesAfter({ state, left: 3 }, true)).toBe(1);
		expect(usesAfter({ state, left: 3 }, false)).toBe(2);
		expect(
			allowanceCovers({ kind: "available", available: 1, renews: true }, 2),
		).toBe(false);
	});

	it("says nothing it cannot know about a stored zero that renews", () => {
		const state = { kind: "renewal-unknown", maxTx: 100 } as const;
		expect(usesAfter({ state }, true)).toBeUndefined();
		expect(allowanceCovers(state, 2)).toBe(false);
		expect(allowanceLine({ kind: "does-not-renew" })).toMatch(/does not renew/);
	});
});
