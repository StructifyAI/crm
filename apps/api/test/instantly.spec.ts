import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { db } from "@crm/db";
import type { AgentTriggerService } from "../src/agent/agent-trigger.service";
import { CompanyDirectoryService } from "../src/companies/company-directory.service";
import { InstantlyFilingService } from "../src/instantly/instantly-filing.service";
import { instantlyState } from "../src/instantly/instantly-state";
import { InstantlySyncService } from "../src/instantly/instantly-sync.service";
import { withDiscardedCrmEvents } from "./agent-trigger.stub";

const suffix = process.env.TEST_RUN_ID ?? "instantly-spec";
const domain = `instantly-${suffix}.test`;
const existingOwnerId = `instantly-existing-owner-${suffix}`;
const mappedOwnerId = `instantly-mapped-owner-${suffix}`;
const queued: string[] = [];

const agent = {
	contactCreated: async (id: string) => {
		queued.push(id);
		return true;
	},
	companyCreated: async () => undefined,
	companyRequested: async () => true,
	fieldBackfillRecords: async () => undefined,
	withCrmEvents: withDiscardedCrmEvents,
} as unknown as AgentTriggerService;

const directory = new CompanyDirectoryService(agent);
const filing = new InstantlyFilingService(db, directory, agent);
const leadSync = new InstantlySyncService(db, filing);

async function clean() {
	await db.instantlyCampaignLead.deleteMany({
		where: { contact: { email: { endsWith: `@${domain}` } } },
	});
	await db.activity.deleteMany({
		where: { contact: { email: { endsWith: `@${domain}` } } },
	});
	await db.deal.deleteMany({
		where: { company: { domain: { in: [domain, `cold-${domain}`] } } },
	});
	await db.contact.deleteMany({ where: { email: { endsWith: `@${domain}` } } });
	await db.instantlyMailbox.deleteMany({
		where: { emailAccount: { endsWith: `@example.test` } },
	});
	await db.activity.deleteMany({
		where: { contact: { email: { endsWith: `@cold-${domain}` } } },
	});
	await db.contact.deleteMany({
		where: { email: { endsWith: `@cold-${domain}` } },
	});
	await db.company.deleteMany({
		where: { domain: { in: [domain, `cold-${domain}`] } },
	});
	await db.user.deleteMany({
		where: { id: { in: [existingOwnerId, mappedOwnerId] } },
	});
}

beforeAll(async () => {
	await clean();
	await db.user.create({
		data: {
			id: mappedOwnerId,
			name: "Mapped Owner",
			email: `${mappedOwnerId}@example.test`,
		},
	});
});
beforeEach(async () => {
	queued.length = 0;
	await db.deal.deleteMany({ where: { company: { domain } } });
	await db.instantlyMailbox.deleteMany({
		where: { emailAccount: { endsWith: `@example.test` } },
	});
});
afterAll(async () => {
	await clean();
	await db.$disconnect();
});

describe("Instantly contact resolution", () => {
	it("assigns a mapped mailbox owner", async () => {
		await db.instantlyMailbox.create({
			data: {
				emailAccount: `sender-${suffix}@example.test`,
				ownerId: mappedOwnerId,
			},
		});

		await filing.resolveContact({
			email: `mapped@${domain}`,
			mailbox: `sender-${suffix}@example.test`,
			reason: "Instantly reply",
			create: true,
		});

		const contact = await db.contact.findUnique({
			where: { email: `mapped@${domain}` },
			select: { ownerId: true, source: true },
		});
		expect(contact).toEqual({ ownerId: mappedOwnerId, source: "INSTANTLY" });
	});

	it("leaves an unmapped mailbox ownerless", async () => {
		await filing.resolveContact({
			email: `unmapped@${domain}`,
			mailbox: `sender-${suffix}@example.test`,
			reason: "Instantly reply",
			create: true,
		});

		const contact = await db.contact.findUnique({
			where: { email: `unmapped@${domain}` },
			select: { ownerId: true },
		});
		expect(contact?.ownerId).toBeNull();
	});

	it("attaches an existing contact without creating another", async () => {
		const contact = await db.contact.create({
			data: {
				email: `existing@${domain}`,
				firstName: "Existing",
				lastName: "Contact",
			},
			select: { id: true },
		});

		const resolved = await filing.resolveContact({
			email: `existing@${domain}`,
			mailbox: `sender-${suffix}@example.test`,
			reason: "Instantly reply",
			create: true,
		});

		expect(resolved).toMatchObject({ id: contact.id, created: false });
		expect(
			await db.contact.count({ where: { email: `existing@${domain}` } }),
		).toBe(1);
	});
});

describe("Instantly campaign leads", () => {
	it("files campaign leads and prunes leads a later pass did not see", async () => {
		const mappedMailbox = `mapped-${suffix}@example.test`;
		const secondMailbox = `second-${suffix}@example.test`;
		await db.instantlyMailbox.create({
			data: { emailAccount: mappedMailbox, ownerId: mappedOwnerId },
		});
		const campaign = {
			id: `campaign-${suffix}`,
			name: "Dinner",
			status: 1,
			email_list: [mappedMailbox, secondMailbox],
			sequences: [{ steps: [{ delay: 1 }, { delay: 2 }, { delay: 1 }] }],
		};
		const firstLead = {
			id: `lead-first-${suffix}`,
			email: `first@${domain}`,
			campaign: campaign.id,
			status: 1,
			email_reply_count: 0,
			timestamp_last_contact: "2026-01-01T00:00:00.000Z",
			status_summary: {
				lastStep: {
					from: mappedMailbox,
					stepID: "0_0_0",
					timestamp_executed: "2026-01-01T00:00:00.000Z",
				},
			},
		};
		const secondLead = {
			id: `lead-second-${suffix}`,
			email: `second@${domain}`,
			campaign: campaign.id,
			status: 3,
			email_reply_count: 0,
		};
		await db.contact.createMany({
			data: [
				{ email: firstLead.email, firstName: "First" },
				{ email: secondLead.email, firstName: "Second" },
			],
		});
		expect(await leadSync.fileLeads(campaign, [firstLead, secondLead])).toEqual(
			{ leads: 2, matched: 2 },
		);
		const stored = await db.instantlyCampaignLead.findUnique({
			where: { leadId: firstLead.id },
			select: { contactId: true, nextContactAt: true },
		});
		expect(stored?.nextContactAt?.toISOString()).toBe(
			"2026-01-03T00:00:00.000Z",
		);
		expect(
			await db.contact.findUnique({
				where: { id: stored?.contactId },
				select: { ownerId: true },
			}),
		).toEqual({ ownerId: mappedOwnerId });
		expect(
			await db.contact.findUnique({
				where: { email: secondLead.email },
				select: { ownerId: true },
			}),
		).toEqual({ ownerId: mappedOwnerId });
		expect(instantlyState(1, 0, new Date("2026-01-01T00:00:00.000Z"))).toBe(
			"active",
		);

		const secondPassStartedAt = new Date();
		await leadSync.fileLeads(campaign, [firstLead]);
		await leadSync.prune(secondPassStartedAt);
		expect(
			await db.instantlyCampaignLead.findUnique({
				where: { leadId: secondLead.id },
			}),
		).toBeNull();
	});

	it("keeps one campaign lead when two Instantly leads now resolve to the same contact", async () => {
		const campaign = {
			id: `campaign-merged-${suffix}`,
			name: "Merged",
			status: 1,
			email_list: [],
			sequences: [{ steps: [{ delay: 1 }] }],
		};
		const contact = await db.contact.create({
			data: { firstName: "Merged", email: `merged@${domain}` },
		});
		await db.instantlyCampaignLead.create({
			data: {
				leadId: `lead-loser-${suffix}`,
				contactId: contact.id,
				campaignId: campaign.id,
				campaignName: campaign.name,
				status: 1,
			},
		});
		const survivingLead = {
			id: `lead-survivor-${suffix}`,
			email: `merged@${domain}`,
			campaign: campaign.id,
			status: 1,
			email_reply_count: 2,
		};
		expect(await leadSync.fileLeads(campaign, [survivingLead])).toEqual({
			leads: 1,
			matched: 1,
		});
		expect(
			await db.instantlyCampaignLead.findMany({
				where: { contactId: contact.id, campaignId: campaign.id },
				select: { leadId: true, replyCount: true },
			}),
		).toEqual([{ leadId: survivingLead.id, replyCount: 2 }]);
	});

	it("backfills unowned contacts and preserves existing owners", async () => {
		await db.user.upsert({
			where: { id: existingOwnerId },
			create: {
				id: existingOwnerId,
				name: "Existing Owner",
				email: `${existingOwnerId}@example.test`,
			},
			update: {},
		});
		const mappedMailbox = `backfill-${suffix}@example.test`;
		await db.instantlyMailbox.create({
			data: { emailAccount: mappedMailbox, ownerId: mappedOwnerId },
		});
		const unowned = await db.contact.create({
			data: {
				email: `backfill-unowned@${domain}`,
				firstName: "Backfill",
				lastName: "Unowned",
			},
			select: { id: true },
		});
		const owned = await db.contact.create({
			data: {
				email: `backfill-owned@${domain}`,
				firstName: "Backfill",
				lastName: "Owned",
				ownerId: existingOwnerId,
			},
			select: { id: true },
		});
		const campaign = {
			id: `backfill-campaign-${suffix}`,
			name: "Backfill",
			status: 1,
			email_list: [mappedMailbox],
		};
		const leads = [
			{
				id: `backfill-unowned-lead-${suffix}`,
				email: `backfill-unowned@${domain}`,
				campaign: campaign.id,
				status: 1,
				email_reply_count: 0,
				status_summary: {
					lastStep: {
						from: mappedMailbox,
						stepID: "0_0_0",
						timestamp_executed: "2026-01-01T00:00:00.000Z",
					},
				},
			},
			{
				id: `backfill-owned-lead-${suffix}`,
				email: `backfill-owned@${domain}`,
				campaign: campaign.id,
				status: 1,
				email_reply_count: 0,
				status_summary: {
					lastStep: {
						from: mappedMailbox,
						stepID: "0_0_0",
						timestamp_executed: "2026-01-01T00:00:00.000Z",
					},
				},
			},
		];
		await leadSync.fileLeads(campaign, leads);

		expect(
			await db.contact.findUnique({
				where: { id: unowned.id },
				select: { ownerId: true },
			}),
		).toEqual({ ownerId: mappedOwnerId });
		expect(
			await db.contact.findUnique({
				where: { id: owned.id },
				select: { ownerId: true },
			}),
		).toEqual({ ownerId: existingOwnerId });
	});

	it("gives a new campaign mailbox the owner its campaign already has", async () => {
		const mappedMailbox = `campaign-mapped-${suffix}@example.test`;
		const newMailbox = `campaign-new-${suffix}@example.test`;
		await db.instantlyMailbox.create({
			data: { emailAccount: mappedMailbox, ownerId: mappedOwnerId },
		});
		const lead = {
			id: `campaign-new-lead-${suffix}`,
			email: `campaign-new@${domain}`,
			status: 1,
			email_reply_count: 0,
			status_summary: {
				lastStep: {
					from: newMailbox,
					stepID: "0_0_0",
					timestamp_executed: "2026-01-01T00:00:00.000Z",
				},
			},
		};
		await db.contact.create({
			data: { email: lead.email, firstName: "Lead" },
		});
		await leadSync.fileLeads(
			{
				id: `campaign-new-${suffix}`,
				name: "New mailboxes",
				status: 1,
				email_list: [mappedMailbox, newMailbox],
			},
			[{ ...lead, campaign: `campaign-new-${suffix}` }],
		);

		expect(
			await db.instantlyMailbox.findUnique({
				where: { emailAccount: newMailbox },
				select: { ownerId: true },
			}),
		).toEqual({ ownerId: mappedOwnerId });
		expect(
			await db.contact.findFirst({
				where: { email: `campaign-new@${domain}` },
				select: { ownerId: true },
			}),
		).toEqual({ ownerId: mappedOwnerId });
	});
});
