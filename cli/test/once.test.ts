import { describe, expect, it } from "vitest";
import { once } from "../src/runtime/once.ts";

describe("once", () => {
	it("runs once and shares the result with every caller", async () => {
		let runs = 0;
		const get = once(async () => {
			runs += 1;
			return runs;
		});
		expect(await Promise.all([get(), get()])).toEqual([1, 1]);
		expect(await get()).toBe(1);
		expect(runs).toBe(1);
	});

	it("runs again after a run that rejected, and keeps the one that succeeds", async () => {
		let runs = 0;
		const get = once(async () => {
			runs += 1;
			if (runs === 1) throw new Error("down");
			return runs;
		});
		const [first, second] = await Promise.allSettled([get(), get()]);
		expect(first.status).toBe("rejected");
		expect(second.status).toBe("rejected");
		expect(runs).toBe(1);
		expect(await get()).toBe(2);
		expect(await get()).toBe(2);
		expect(runs).toBe(2);
	});
});
