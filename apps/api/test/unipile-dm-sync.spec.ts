import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db, Prisma } from "@crm/db";
import { SETTINGS_ID } from "@crm/db/settings";
import type {
	UnipileAccount,
	UnipileChat,
	UnipileMessage,
} from "@crm/validation/unipile-api";
import type { AgentTriggerService } from "../src/agent/agent-trigger.service";
import { ActivityStampService } from "../src/crm/activity-stamp.service";
import { ConversionService } from "../src/currency/conversion.service";
import { DealsService } from "../src/deals/deals.service";
import { ExtrovertFilingService } from "../src/extrovert/extrovert-filing.service";
import { FieldsService } from "../src/fields/fields.service";
import { UnipileClient } from "../src/unipile/unipile.client";
import { UnipileDmSyncService } from "../src/unipile/unipile-dm-sync.service";
import { withDiscardedCrmEvents } from "./agent-trigger.stub";
import { noContactEvents } from "./contact-events.stub";

const suffix = process.env.TEST_RUN_ID ?? "unipile-spec";
const ownerId = `unipile-owner-${suffix}`;
const seatName = `Alex Seat ${suffix}`;
const agent = {
	withCrmEvents: withDiscardedCrmEvents,
} as unknown as AgentTriggerService;
const stamp = new ActivityStampService(db);
const deals = new DealsService(
	db,
	agent,
	stamp,
	new ConversionService(db),
	new FieldsService(db, agent),
	noContactEvents,
);
const filing = new ExtrovertFilingService(db, agent, stamp, deals);
const account: UnipileAccount = {
	id: `account-${suffix}`,
	name: seatName,
	type: "LINKEDIN",
	sources: [{ status: "OK" }],
};

function minutesAgo(minutes: number): string {
	return new Date(Date.now() - minutes * 60_000).toISOString();
}

function fakeUnipile(input: {
	chats: UnipileChat[];
	messages: Record<string, UnipileMessage[]>;
	relations: Record<string, string>;
	profiles: Record<string, string>;
}) {
	const profileLookups: string[] = [];
	const client = {
		configured: () => true,
		listAccounts: async () => [account],
		listChats: async () => ({ items: input.chats, cursor: null }),
		getChat: async (id: string) =>
			input.chats.find((chat) => chat.id === id) ?? null,
		listMessages: async (id: string) => input.messages[id] ?? [],
		listRelations: async () => ({
			items: Object.entries(input.relations).map(([member_id, slug]) => ({
				member_id,
				public_identifier: slug,
			})),
			cursor: null,
		}),
		getProfile: async (_accountId: string, providerId: string) => {
			profileLookups.push(providerId);
			return { public_identifier: input.profiles[providerId] ?? null };
		},
	} as unknown as UnipileClient;
	return { client, profileLookups };
}

async function autoField() {
	return db.fieldDefinition.upsert({
		where: { entity_key: { entity: "DEAL", key: "auto" } },
		create: {
			entity: "DEAL",
			key: "auto",
			label: "Auto",
			type: "CHECKBOX",
			agentFilled: false,
			position: 0,
		},
		update: {},
		select: { id: true },
	});
}

async function motionField() {
	const field = await db.fieldDefinition.upsert({
		where: { entity_key: { entity: "DEAL", key: "motion" } },
		create: {
			entity: "DEAL",
			key: "motion",
			label: "Motion",
			type: "SELECT",
			agentFilled: false,
			position: 1,
		},
		update: {},
		select: { id: true },
	});
	const direct =
		(await db.fieldOption.findFirst({
			where: { fieldId: field.id, label: "Direct" },
			select: { id: true },
		})) ??
		(await db.fieldOption.create({
			data: { fieldId: field.id, label: "Direct", position: 0 },
			select: { id: true },
		}));
	return { id: field.id, directId: direct.id };
}

async function contact(slug: string) {
	return db.contact.create({
		data: {
			firstName: "Eric",
			lastName: slug,
			linkedinUrl: `https://www.linkedin.com/in/${slug}`,
		},
		select: { id: true },
	});
}

async function clean() {
	await db.activity.deleteMany({
		where: { contact: { lastName: { startsWith: `unipile-${suffix}` } } },
	});
	await db.deal.deleteMany({
		where: { company: { name: { startsWith: `UnipileCo ${suffix}` } } },
	});
	await db.company.deleteMany({
		where: { name: { startsWith: `UnipileCo ${suffix}` } },
	});
	await db.contact.deleteMany({
		where: { lastName: { startsWith: `unipile-${suffix}` } },
	});
	await db.appSetting.upsert({
		where: { id: SETTINGS_ID },
		create: { id: SETTINGS_ID },
		update: { unipileDmState: Prisma.JsonNull, unipileDmSyncAt: null },
	});
}

beforeAll(async () => {
	await clean();
	await db.user.upsert({
		where: { id: ownerId },
		create: { id: ownerId, name: seatName, email: `${ownerId}@example.test` },
		update: { name: seatName },
	});
});

afterAll(async () => {
	await clean();
	await db.user.deleteMany({ where: { id: ownerId } });
});

describe("Unipile DM sync", () => {
	it("files chats by LinkedIn slug, updates them in place, and takes over Extrovert threads", async () => {
		const connected = await contact(`unipile-${suffix}-connected`);
		const migrated = await contact(`unipile-${suffix}-migrated`);
		const extrovertDm = await db.activity.create({
			data: {
				type: "NOTE",
				subject: `LinkedIn messages with ${seatName}`,
				body: "old transcript",
				contactId: migrated.id,
				occurredAt: new Date(minutesAgo(600)),
				createdById: ownerId,
				meta: {
					automated: true,
					source: "extrovert",
					extrovert: { kind: "dm", key: "c-1", lastMessageAt: minutesAgo(600) },
				},
			},
			select: { id: true },
		});
		const chats: UnipileChat[] = [
			{
				id: "chat-a",
				type: 0,
				timestamp: minutesAgo(5),
				attendee_provider_id: "p-a",
			},
			{
				id: "chat-b",
				type: 0,
				timestamp: minutesAgo(10),
				attendee_provider_id: "p-b",
			},
			{
				id: "chat-c",
				type: 0,
				timestamp: minutesAgo(15),
				attendee_provider_id: "p-c",
			},
		];
		const messages = {
			"chat-a": [
				{ text: "Hi Eric", timestamp: minutesAgo(7), is_sender: 1 },
				{ text: "Sure, add me", timestamp: minutesAgo(5), is_sender: 0 },
			],
			"chat-b": [
				{ text: "Following up", timestamp: minutesAgo(10), is_sender: 1 },
			],
			"chat-c": [{ text: "Stranger", timestamp: minutesAgo(15), is_sender: 0 }],
		};
		const { client } = fakeUnipile({
			chats,
			messages,
			relations: {
				"p-a": `unipile-${suffix}-connected`,
				"p-b": `unipile-${suffix}-migrated`,
				"p-c": `unipile-${suffix}-nobody`,
			},
			profiles: {},
		});
		const sync = new UnipileDmSyncService(
			db,
			client,
			filing,
			stamp,
			noContactEvents,
		);

		await expect(sync.run()).resolves.toMatchObject({
			complete: true,
			filed: 2,
			unmatched: 1,
		});
		const filed = await db.activity.findFirstOrThrow({
			where: { contactId: connected.id },
			select: { id: true, body: true, createdById: true },
		});
		expect(filed.body).toContain(`${seatName} (`);
		expect(filed.body).toEndWith("Sure, add me");
		expect(filed.createdById).toBe(ownerId);
		expect(
			await db.activity.findMany({
				where: { contactId: migrated.id },
				select: { id: true, body: true },
			}),
		).toEqual([
			{ id: extrovertDm.id, body: expect.stringContaining("Following up") },
		]);

		await expect(sync.run()).resolves.toMatchObject({ filed: 0 });

		const newer = minutesAgo(1);
		chats[0] = { ...chats[0], id: "chat-a", type: 0, timestamp: newer };
		messages["chat-a"]?.push({
			text: "Watched the demo",
			timestamp: newer,
			is_sender: 0,
		});
		await expect(sync.run()).resolves.toMatchObject({ filed: 1 });
		const updated = await db.activity.findMany({
			where: { contactId: connected.id },
			select: { id: true, body: true },
		});
		expect(updated).toEqual([
			{ id: filed.id, body: expect.stringContaining("Watched the demo") },
		]);
	});

	it("queues chats that need a profile lookup beyond the tick cap", async () => {
		await db.appSetting.update({
			where: { id: SETTINGS_ID },
			data: { unipileDmState: Prisma.JsonNull },
		});
		const first = await contact(`unipile-${suffix}-inmail-1`);
		const second = await contact(`unipile-${suffix}-inmail-2`);
		const chats: UnipileChat[] = [
			{
				id: "chat-x",
				type: 0,
				timestamp: minutesAgo(3),
				attendee_provider_id: "p-x",
			},
			{
				id: "chat-y",
				type: 0,
				timestamp: minutesAgo(4),
				attendee_provider_id: "p-y",
			},
		];
		const { client, profileLookups } = fakeUnipile({
			chats,
			messages: {
				"chat-x": [
					{ text: "InMail one", timestamp: minutesAgo(3), is_sender: 1 },
				],
				"chat-y": [
					{ text: "InMail two", timestamp: minutesAgo(4), is_sender: 1 },
				],
			},
			relations: {},
			profiles: {
				"p-x": `unipile-${suffix}-inmail-1`,
				"p-y": `unipile-${suffix}-inmail-2`,
			},
		});
		const sync = new UnipileDmSyncService(
			db,
			client,
			filing,
			stamp,
			noContactEvents,
		);

		await expect(sync.run()).resolves.toMatchObject({ filed: 1, deferred: 1 });
		expect(await db.activity.count({ where: { contactId: first.id } })).toBe(1);
		expect(await db.activity.count({ where: { contactId: second.id } })).toBe(
			0,
		);

		await expect(sync.run()).resolves.toMatchObject({ filed: 1, deferred: 0 });
		expect(await db.activity.count({ where: { contactId: second.id } })).toBe(
			1,
		);
		expect(profileLookups).toEqual(["p-x", "p-y"]);
	});

	it("opens one ENGAGED deal on an inbound reply and none on outbound-only threads", async () => {
		await db.appSetting.update({
			where: { id: SETTINGS_ID },
			data: { unipileDmState: Prisma.JsonNull },
		});
		const replyCompany = await db.company.create({
			data: { name: `UnipileCo ${suffix}-reply` },
			select: { id: true },
		});
		const outboundCompany = await db.company.create({
			data: { name: `UnipileCo ${suffix}-outbound` },
			select: { id: true },
		});
		const replyContact = await db.contact.create({
			data: {
				firstName: "Reply",
				lastName: `unipile-${suffix}-reply`,
				linkedinUrl: `https://www.linkedin.com/in/unipile-${suffix}-reply`,
				companyId: replyCompany.id,
				ownerId,
			},
			select: { id: true },
		});
		const outboundContact = await db.contact.create({
			data: {
				firstName: "Outbound",
				lastName: `unipile-${suffix}-outbound`,
				linkedinUrl: `https://www.linkedin.com/in/unipile-${suffix}-outbound`,
				companyId: outboundCompany.id,
				ownerId,
			},
			select: { id: true },
		});
		const chats: UnipileChat[] = [
			{
				id: "chat-reply",
				type: 0,
				timestamp: minutesAgo(5),
				attendee_provider_id: "p-reply",
			},
			{
				id: "chat-outbound",
				type: 0,
				timestamp: minutesAgo(4),
				attendee_provider_id: "p-outbound",
			},
		];
		const messages = {
			"chat-reply": [
				{
					text: "Alex these are developed internally",
					timestamp: minutesAgo(6),
					is_sender: 0,
				},
			],
			"chat-outbound": [
				{ text: "Following up", timestamp: minutesAgo(5), is_sender: 1 },
			],
		};
		const { client } = fakeUnipile({
			chats,
			messages,
			relations: {
				"p-reply": `unipile-${suffix}-reply`,
				"p-outbound": `unipile-${suffix}-outbound`,
			},
			profiles: {},
		});
		const sync = new UnipileDmSyncService(
			db,
			client,
			filing,
			stamp,
			noContactEvents,
		);

		await expect(sync.run()).resolves.toMatchObject({ filed: 2 });

		const opened = await db.deal.findMany({
			where: { companyId: { in: [replyCompany.id, outboundCompany.id] } },
			select: { id: true, companyId: true, stage: true, name: true },
		});
		expect(opened).toEqual([
			{
				id: expect.any(String),
				companyId: replyCompany.id,
				stage: "ENGAGED",
				name: `UnipileCo ${suffix}-reply`,
			},
		]);
		const dealId = opened[0]?.id;
		if (!dealId) throw new Error("expected the reply to open a deal");
		expect(
			await db.dealContact.findFirst({
				where: { dealId, contactId: replyContact.id },
			}),
		).not.toBeNull();
		expect(
			await db.activity.findFirstOrThrow({
				where: { contactId: replyContact.id },
				select: { dealId: true },
			}),
		).toEqual({ dealId });
		expect(
			await db.activity.findFirstOrThrow({
				where: { contactId: outboundContact.id },
				select: { dealId: true },
			}),
		).toEqual({ dealId: null });

		const newer = minutesAgo(1);
		chats[0] = { ...chats[0], id: "chat-reply", type: 0, timestamp: newer };
		messages["chat-reply"]?.push({
			text: "Tell me more",
			timestamp: newer,
			is_sender: 0,
		});
		await expect(sync.run()).resolves.toMatchObject({ filed: 1 });
		expect(await db.deal.count({ where: { companyId: replyCompany.id } })).toBe(
			1,
		);
	});

	it("turns auto on for a reply deal only when the contact got automatic outbound", async () => {
		await db.appSetting.update({
			where: { id: SETTINGS_ID },
			data: { unipileDmState: Prisma.JsonNull },
		});
		const field = await autoField();
		const motion = await motionField();
		const people = await Promise.all(
			["outreached", "friend", "prospect"].map(async (kind) => {
				const company = await db.company.create({
					data: { name: `UnipileCo ${suffix}-${kind}` },
					select: { id: true },
				});
				const person = await db.contact.create({
					data: {
						firstName: kind,
						lastName: `unipile-${suffix}-${kind}`,
						linkedinUrl: `https://www.linkedin.com/in/unipile-${suffix}-${kind}`,
						companyId: company.id,
						ownerId,
					},
					select: { id: true },
				});
				return { companyId: company.id, contactId: person.id };
			}),
		);
		const [outreached, friend, prospect] = people;
		if (!outreached || !friend || !prospect) {
			throw new Error("expected three contacts");
		}
		await db.extrovertProspect.create({
			data: {
				id: `extrovert-${suffix}-prospect`,
				contactId: prospect.contactId,
				campaignId: `campaign-${suffix}`,
				directComments: 1,
				indirectComments: 0,
				likes: 0,
				lastSeenAt: new Date(),
			},
		});
		await db.activity.create({
			data: {
				type: "NOTE",
				subject: "LinkedIn message sent",
				contactId: outreached.contactId,
				direction: "OUT",
				createdById: ownerId,
				meta: { automated: true, source: "linkedin-drain" },
			},
		});
		const { client } = fakeUnipile({
			chats: [
				{
					id: "chat-outreached",
					type: 0,
					timestamp: minutesAgo(3),
					attendee_provider_id: "p-outreached",
				},
				{
					id: "chat-friend",
					type: 0,
					timestamp: minutesAgo(2),
					attendee_provider_id: "p-friend",
				},
				{
					id: "chat-prospect",
					type: 0,
					timestamp: minutesAgo(1),
					attendee_provider_id: "p-prospect",
				},
			],
			messages: {
				"chat-outreached": [
					{ text: "Sure, send dates", timestamp: minutesAgo(3), is_sender: 0 },
				],
				"chat-friend": [
					{ text: "Are you hiring?", timestamp: minutesAgo(2), is_sender: 0 },
				],
				"chat-prospect": [
					{ text: "Tell me more", timestamp: minutesAgo(1), is_sender: 0 },
				],
			},
			relations: {
				"p-outreached": `unipile-${suffix}-outreached`,
				"p-friend": `unipile-${suffix}-friend`,
				"p-prospect": `unipile-${suffix}-prospect`,
			},
			profiles: {},
		});

		await new UnipileDmSyncService(
			db,
			client,
			filing,
			stamp,
			noContactEvents,
		).run();

		const opened = await db.deal.findMany({
			where: {
				companyId: {
					in: [outreached.companyId, friend.companyId, prospect.companyId],
				},
			},
			select: { id: true, companyId: true },
		});
		expect(opened).toHaveLength(3);
		const automatic = await db.fieldValue.findMany({
			where: { fieldId: field.id, dealId: { in: opened.map((d) => d.id) } },
			select: { dealId: true, bool: true },
		});
		expect(automatic).toHaveLength(2);
		expect(new Set(automatic.map((value) => value.dealId))).toEqual(
			new Set(
				opened.filter((d) => d.companyId !== friend.companyId).map((d) => d.id),
			),
		);
		expect(automatic.every((value) => value.bool)).toBe(true);
		const motions = await db.fieldValue.findMany({
			where: { fieldId: motion.id, dealId: { in: opened.map((d) => d.id) } },
			select: { optionId: true },
		});
		expect(motions).toEqual(opened.map(() => ({ optionId: motion.directId })));
	});

	it("files replies from an archived contact without turning on auto", async () => {
		await db.appSetting.update({
			where: { id: SETTINGS_ID },
			data: { unipileDmState: Prisma.JsonNull },
		});
		const field = await autoField();
		const company = await db.company.create({
			data: { name: `UnipileCo ${suffix}-archived` },
		});
		const person = await db.contact.create({
			data: {
				firstName: "Archived",
				lastName: `unipile-${suffix}-archived`,
				archivedAt: new Date(),
				companyId: company.id,
				ownerId,
			},
		});
		const chatId = "chat-archived-reply";
		const timestamp = minutesAgo(1);
		const activity = await db.activity.create({
			data: {
				type: "NOTE",
				subject: "LinkedIn message sent",
				contactId: person.id,
				direction: "OUT",
				createdById: ownerId,
				meta: {
					automated: true,
					source: "unipile",
					unipile: {
						kind: "dm",
						chatId,
						accountId: account.id,
						syncedThrough: minutesAgo(2),
					},
				},
			},
		});
		await db.activity.create({
			data: {
				type: "NOTE",
				contactId: person.id,
				direction: "OUT",
				createdById: ownerId,
				meta: { automated: true, source: "linkedin-drain" },
			},
		});
		const { client } = fakeUnipile({
			chats: [
				{ id: chatId, type: 0, timestamp, attendee_provider_id: "p-archived" },
			],
			messages: { [chatId]: [{ text: "Let's talk", timestamp, is_sender: 0 }] },
			relations: {},
			profiles: {},
		});
		const result = await new UnipileDmSyncService(
			db,
			client,
			filing,
			stamp,
			noContactEvents,
		).run();

		expect(result.filed).toBe(1);
		const deal = await db.deal.findFirstOrThrow({
			where: { companyId: company.id },
			include: { contacts: true },
		});
		expect(deal.contacts.map(({ contactId }) => contactId)).toEqual([
			person.id,
		]);
		expect(
			await db.activity.findUnique({
				where: { id: activity.id },
				select: { dealId: true },
			}),
		).toEqual({ dealId: deal.id });
		expect(
			await db.fieldValue.findUnique({
				where: { fieldId_dealId: { fieldId: field.id, dealId: deal.id } },
				select: { bool: true },
			}),
		).toEqual({ bool: false });
	});

	it("resolves a new chat before the deferred backlog", async () => {
		await db.appSetting.update({
			where: { id: SETTINGS_ID },
			data: { unipileDmState: Prisma.JsonNull },
		});
		const backlog = await contact(`unipile-${suffix}-backlog`);
		const fresh = await contact(`unipile-${suffix}-fresh`);
		const chats: UnipileChat[] = [
			{
				id: "chat-old-1",
				type: 0,
				timestamp: minutesAgo(10),
				attendee_provider_id: "p-old-1",
			},
			{
				id: "chat-old-2",
				type: 0,
				timestamp: minutesAgo(11),
				attendee_provider_id: "p-old-2",
			},
		];
		const { client, profileLookups } = fakeUnipile({
			chats,
			messages: {
				"chat-old-1": [
					{ text: "Old one", timestamp: minutesAgo(10), is_sender: 1 },
				],
				"chat-old-2": [
					{ text: "Old two", timestamp: minutesAgo(11), is_sender: 1 },
				],
				"chat-new": [
					{ text: "Fresh InMail", timestamp: minutesAgo(1), is_sender: 1 },
				],
			},
			relations: {},
			profiles: {
				"p-old-1": `unipile-${suffix}-missing`,
				"p-old-2": `unipile-${suffix}-backlog`,
				"p-new": `unipile-${suffix}-fresh`,
			},
		});
		const sync = new UnipileDmSyncService(
			db,
			client,
			filing,
			stamp,
			noContactEvents,
		);

		await expect(sync.run()).resolves.toMatchObject({ deferred: 1 });
		chats.unshift({
			id: "chat-new",
			type: 0,
			timestamp: minutesAgo(1),
			attendee_provider_id: "p-new",
		});

		await expect(sync.run()).resolves.toMatchObject({ filed: 1 });
		expect(profileLookups).toEqual(["p-old-1", "p-new"]);
		expect(await db.activity.count({ where: { contactId: fresh.id } })).toBe(1);
		expect(await db.activity.count({ where: { contactId: backlog.id } })).toBe(
			0,
		);

		await expect(sync.run()).resolves.toMatchObject({ filed: 1 });
		expect(await db.activity.count({ where: { contactId: backlog.id } })).toBe(
			1,
		);
	});
});

describe("Unipile client", () => {
	it("treats an unreachable profile as unresolved", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ status: 422, type: "errors/invalid_recipient" }),
				{ status: 422 },
			)) as unknown as typeof fetch;
		try {
			const config = {
				get: (key: string) =>
					key === "UNIPILE_DSN" ? "https://api1.unipile.test:1" : "key",
			} as unknown as ConstructorParameters<typeof UnipileClient>[0];
			await expect(
				new UnipileClient(config).getProfile("account", "11248046"),
			).resolves.toBeNull();
			await expect(new UnipileClient(config).getChat("chat")).rejects.toThrow(
				"status 422",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
