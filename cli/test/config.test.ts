import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	describeSettings,
	getSetting,
	loadConfig,
	networkOf,
	profileOf,
	readSettings,
	readSettingsFile,
	refuseRetired,
	rpIdOf,
	setSetting,
	settingsPath,
	writeSettingsFile,
} from "../src/config.ts";

const dirs: string[] = [];
const home = (prefix = "zkmoney-cfg-") => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	delete process.env.ZKMONEY_HOME;
	delete process.env.ZKMONEY_NODE_URL;
	delete process.env.ZKMONEY_PROFILE;
});

/** What `run` throws, or undefined when it returns. */
const thrown = (run: () => void): unknown => {
	try {
		run();
	} catch (err) {
		return err;
	}
	return undefined;
};

describe("settings", () => {
	it("round-trips nested keys through a network's file", () => {
		const dir = home();
		const path = settingsPath(dir, "mainnet");
		let s = setSetting(
			readSettingsFile(path),
			"node.url",
			"https://node.example/rpc",
		);
		s = setSetting(
			s,
			"addresses.registry",
			"0xa9863b8f573d62377d987ccb9af6e0000f99d14a",
		);
		writeSettingsFile(path, s);
		const back = readSettings(dir, "mainnet");
		expect(getSetting(back, "node.url")).toBe("https://node.example/rpc");
		expect(getSetting(back, "addresses.registry")).toBe(
			"0xa9863b8f573d62377d987ccb9af6e0000f99d14a",
		);
		const cleared = setSetting(back, "node.url", undefined);
		expect(getSetting(cleared, "node.url")).toBeUndefined();
		expect(cleared.node).toBeUndefined();
	});

	it("keeps each profile's node key apart, over values the home file gives every profile", () => {
		const dir = home();
		writeSettingsFile(settingsPath(dir), {
			profile: "staging",
			l1: { rpc: "https://l1.example/" },
		});
		writeSettingsFile(settingsPath(dir, "mainnet"), {
			node: { apiKey: "mainnet-key" },
		});
		writeSettingsFile(settingsPath(dir, "staging"), {
			node: { apiKey: "staging-key" },
		});
		expect(getSetting(readSettings(dir, "mainnet"), "node.apiKey")).toBe(
			"mainnet-key",
		);
		expect(getSetting(readSettings(dir, "staging"), "node.apiKey")).toBe(
			"staging-key",
		);
		expect(getSetting(readSettings(dir, "mainnet"), "l1.rpc")).toBe(
			"https://l1.example/",
		);
		writeSettingsFile(settingsPath(dir, "mainnet"), {
			l1: { rpc: "https://own.example/" },
		});
		expect(getSetting(readSettings(dir, "mainnet"), "l1.rpc")).toBe(
			"https://own.example/",
		);
	});

	it("rejects a value the schema refuses", () => {
		expect(() => setSetting({}, "node.url", "not a url")).toThrow(/node.url/);
		expect(() => setSetting({}, "defaults.asset", "BTC")).toThrow(
			/defaults.asset/,
		);
	});

	it("reports the source of each value, flag and env over file", () => {
		process.env.ZKMONEY_NODE_URL = "https://env.example/rpc";
		const s = setSetting({}, "node.url", "https://file.example/rpc");
		const row = describeSettings(s).find((r) => r.key === "node.url");
		expect(row).toEqual({
			key: "node.url",
			value: "https://env.example/rpc",
			source: "env",
		});
		delete process.env.ZKMONEY_NODE_URL;
		expect(describeSettings(s).find((r) => r.key === "node.url")?.source).toBe(
			"file",
		);
		expect(describeSettings({}).find((r) => r.key === "node.url")?.source).toBe(
			"profile",
		);
		expect(
			describeSettings({}, "staging").find((r) => r.key === "profile"),
		).toEqual({
			key: "profile",
			value: "staging",
			source: "flag",
		});
	});
});

describe("profiles", () => {
	it("picks the profile from the flag, then the environment, then the home file", () => {
		const dir = home();
		expect(profileOf(dir)).toBe("mainnet");
		writeSettingsFile(settingsPath(dir), { profile: "staging" });
		expect(profileOf(dir)).toBe("staging");
		process.env.ZKMONEY_PROFILE = "sandbox";
		expect(profileOf(dir)).toBe("sandbox");
		expect(profileOf(dir, "mainnet")).toBe("mainnet");
	});

	it("runs staging on mainnet and dev on testnet", () => {
		expect(networkOf("mainnet")).toBe("mainnet");
		expect(networkOf("staging")).toBe("mainnet");
		expect(networkOf("dev")).toBe("testnet");
		expect(networkOf("custom")).toBe("custom");
	});

	it("makes an account for the relying party of the profile's web wallet", () => {
		expect(rpIdOf("mainnet")).toBe("auth.zk.money");
		expect(rpIdOf("staging")).toBe("staging.zk.money");
		expect(rpIdOf("dev")).toBe("dev.zk.money");
		expect(rpIdOf("sandbox")).toBe("localhost");
		expect(rpIdOf("custom")).toBe("localhost");
	});

	it("refuses a retired profile name before any fetch, and an unknown one for its missing document", async () => {
		const dir = home();
		const noFetch = () => Promise.reject(new Error("nothing to fetch"));
		await expect(
			loadConfig({ home: dir, profile: "testnet" }, noFetch),
		).rejects.toMatchObject({ message: 'the "testnet" profile is retired' });
		await expect(
			loadConfig({ home: dir, profile: "custom" }, noFetch),
		).rejects.toThrow(/no config profile is known for "custom"/);
	});

	it("names a retired profile's replacements in the words that change where it is set", () => {
		const dir = home();
		process.env.ZKMONEY_HOME = dir;
		const kept = `; the files under ${join(dir, "testnet")} stay where they are`;
		expect(thrown(() => refuseRetired({ profile: "testnet" }))).toMatchObject({
			message: 'the "testnet" profile is retired',
			hint: `pass \`--profile dev\` (Sepolia) or \`--profile staging\` (mainnet)${kept}`,
		});
		process.env.ZKMONEY_PROFILE = "testnet";
		expect(thrown(() => refuseRetired({}))).toMatchObject({
			hint: `set ZKMONEY_PROFILE to \`dev\` (Sepolia) or \`staging\` (mainnet)${kept}`,
		});
		delete process.env.ZKMONEY_PROFILE;
		writeSettingsFile(settingsPath(dir), { profile: "testnet" });
		expect(thrown(() => refuseRetired({}))).toMatchObject({
			hint: `run \`zkmoney config set profile dev\` (Sepolia) or \`zkmoney config set profile staging\` (mainnet)${kept}`,
		});
	});

	it("repeats a home that --home named in the command it suggests", () => {
		const dir = home("zkmoney cfg-");
		writeSettingsFile(settingsPath(dir), { profile: "testnet" });
		expect(thrown(() => refuseRetired({ home: dir }))).toMatchObject({
			hint: expect.stringContaining(
				`run \`zkmoney --home '${dir}' config set profile dev\` (Sepolia) or `,
			),
		});
	});

	it("lets through a retired name with a profile document of its own, and any other name", () => {
		const dir = home();
		const profileUrl = "https://profiles.example/testnet.json";
		const flags = { home: dir, profile: "testnet" };
		expect(
			thrown(() => refuseRetired({ home: dir, profile: "staging" })),
		).toBeUndefined();
		expect(
			thrown(() => refuseRetired({ home: dir, profile: "custom" })),
		).toBeUndefined();
		expect(
			thrown(() => refuseRetired({ ...flags, profileUrl })),
		).toBeUndefined();
		writeSettingsFile(settingsPath(dir, "testnet"), { profileUrl });
		expect(thrown(() => refuseRetired(flags))).toBeUndefined();
	});
});
