import { Command } from "commander";
import { getAddress, isAddress } from "viem";
import {
	type Contact,
	type Contacts,
	normalizeTag,
	resolveTagViaRegistry,
	validateAddress,
} from "../frontCore.ts";
import { fail, fields, print, shorten, table } from "../output.ts";
import { stores } from "../runtime/stores.ts";
import { registryOpts } from "../runtime/sync.ts";
import { openStorage, withRuntime } from "./shared.ts";

/** The contact book alone, without a PXE. */
async function contactsOf(cmd: Command): Promise<Contacts> {
	return stores((await openStorage(cmd)).storage).contacts;
}

const live = (c: Contact) => !c.l1Wallet?.deletedAt;
const kindOf = (c: Contact) => c.addressKind ?? "aztec-l2";

export function findContact(
	contacts: Contact[],
	name: string,
): Contact | undefined {
	const needle = name.trim().toLowerCase();
	return contacts.find((c) => live(c) && c.name.toLowerCase() === needle);
}

const NETWORK_OF_KIND: Record<string, string> = {
	"ethereum-l1": "ethereum",
	"aztec-l2": "zk.money",
};

function describe(c: Contact, full?: boolean): string[] {
	return [
		c.name,
		NETWORK_OF_KIND[kindOf(c)] ?? "pending",
		c.tag ? `@${c.tag}` : "",
		shorten(c.address, full),
	];
}

/** Says so when the book already held the address under another name, which the save kept. */
const mergedNote = (saved: Contact, label: string, what: string) =>
	saved.name !== label
		? `that ${what} was already saved under this name`
		: undefined;

async function addEthereum(
	cmd: Command,
	label: string,
	address: string,
): Promise<void> {
	if (!isAddress(address)) fail(`"${address}" is not an Ethereum address`);
	const saved = await (await contactsOf(cmd)).upsertL1WalletContact({
		name: label,
		address: getAddress(address),
		provider: "manual",
		walletName: label,
		provenance: "saved-recipient",
		userLabeled: true,
	});
	print(
		fields([
			["Saved", saved.name],
			["Ethereum", saved.address],
		]),
	);
}

async function addL2(
	cmd: Command,
	label: string,
	address: string,
): Promise<void> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(address) || !validateAddress(address))
		fail(`"${address}" is not an L2 address`);
	const saved = await (await contactsOf(cmd)).addOrMergeContact({
		name: label,
		address,
		addressKind: "aztec-l2",
	});
	print(
		fields([
			["Saved", saved.name],
			["L2 address", saved.address],
			["Note", mergedNote(saved, label, "address")],
		]),
	);
}

/** A tag is saved with the address the registry names for it now. */
async function addTag(
	cmd: Command,
	label: string,
	text: string,
): Promise<void> {
	const tag = normalizeTag(text);
	if (!tag) fail(`"${text}" is not a tag`, "a tag is letters, digits, _ and -");
	await withRuntime(cmd, async (rt) => {
		const resolved = await resolveTagViaRegistry(tag, registryOpts(rt));
		if (resolved.status === "notFound") fail(`@${tag} is not registered`);
		if (resolved.status === "staleRollup")
			fail(`@${tag} has not upgraded to the current network yet`);
		const saved = await stores(rt.storage).contacts.addOrMergeContact({
			name: label,
			address: resolved.l2Address,
			addressKind: "aztec-l2",
			tag,
			verified: true,
		});
		print(
			fields([
				["Saved", saved.name],
				["Tag", `@${saved.tag ?? tag}`],
				["L2 address", saved.address],
				["Note", mergedNote(saved, label, "tag")],
			]),
		);
	});
}

async function add(
	name: string,
	opts: { tag?: string; eth?: string; l2?: string },
	cmd: Command,
): Promise<void> {
	const label = name.trim();
	if (!label) fail("the name is empty");
	const given = [opts.tag, opts.eth, opts.l2].filter((v) => v !== undefined);
	if (given.length !== 1) fail("give exactly one of --tag, --eth or --l2");
	if (opts.eth !== undefined) return addEthereum(cmd, label, opts.eth);
	if (opts.l2 !== undefined) return addL2(cmd, label, opts.l2);
	if (opts.tag !== undefined) return addTag(cmd, label, opts.tag);
}

async function list(opts: { full?: boolean }, cmd: Command): Promise<void> {
	const rows = [...(await (await contactsOf(cmd)).all())].filter(live);
	if (!rows.length) return print("No contacts yet.");
	print(
		table(
			rows
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((c) => describe(c, opts.full)),
			["name", "network", "tag", "address"],
		),
	);
}

async function remove(
	name: string,
	_opts: unknown,
	cmd: Command,
): Promise<void> {
	const contacts = await contactsOf(cmd);
	const contact = findContact([...(await contacts.all())], name);
	if (!contact) fail(`no contact "${name}"`);
	const kind = kindOf(contact);
	await contacts.removeEntry(
		kind === "ethereum-l1"
			? {
					address: contact.address,
					addressKind: kind,
					provider: contact.l1Wallet?.provider ?? "manual",
				}
			: { address: contact.address, addressKind: kind },
	);
	print(`removed ${contact.name}`);
}

export function contactsCommand(): Command {
	const cmd = new Command("contacts").description(
		"saved recipients: tags, L2 addresses, Ethereum addresses",
	);

	cmd
		.command("add <name>")
		.description("save a recipient under a name")
		.option("--tag <tag>", "a registered tag, resolved on the registry now")
		.option("--eth <address>", "an Ethereum address, for withdrawals")
		.option("--l2 <address>", "a 0x L2 address")
		.action(add);

	cmd
		.command("list")
		.description("every saved contact")
		.option("--full", "print full addresses")
		.action(list);

	cmd
		.command("remove <name>")
		.description("forget a saved contact")
		.action(remove);

	return cmd;
}
