import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "@crm/db";
import type { AgentTriggerService } from "../src/agent/agent-trigger.service";
import { ActivityStampService } from "../src/crm/activity-stamp.service";
import { ConversionService } from "../src/currency/conversion.service";
import { dealCreateInput } from "../src/deals/deals.contracts";
import { DealsService } from "../src/deals/deals.service";
import { FieldsService } from "../src/fields/fields.service";
import { withDiscardedCrmEvents } from "./agent-trigger.stub";
import { noContactEvents } from "./contact-events.stub";

const suffix = process.env.TEST_RUN_ID ?? "deal-contacts-spec";
const userId = `user-${suffix}`;
const domain = `dealpeople-${suffix}.test`;
const otherDomain = `elsewhere-${suffix}.test`;

const agent = {
	withCrmEvents: withDiscardedCrmEvents,
} as unknown as AgentTriggerService;
const fields = new FieldsService(db, {
	fieldBackfillNewRecords: async () => undefined,
} as never);

const deals = new DealsService(
	db,
	agent,
	new ActivityStampService(db),
	new ConversionService(db),
	fields,
	noContactEvents,
);

let companyId: string;
let dealId: string;
let championId: string;
let colleagueId: string;
let outsiderId: string;

async function clean() {
	await db.deal.deleteMany({ where: { company: { domain } } });
	await db.contact.deleteMany({
		where: { company: { domain: { in: [domain, otherDomain] } } },
	});
	await db.company.deleteMany({
		where: { domain: { in: [domain, otherDomain] } },
	});
	await db.user.deleteMany({ where: { id: userId } });
}

beforeAll(async () => {
	await clean();

	await db.user.create({
		data: {
			id: userId,
			name: "Deal Rep",
			email: `${userId}@example.test`,
			emailVerified: true,
		},
	});

	const company = await db.company.create({
		data: { name: `People Co ${suffix}`, domain },
		select: { id: true },
	});
	companyId = company.id;

	const other = await db.company.create({
		data: { name: `Other Co ${suffix}`, domain: otherDomain },
		select: { id: true },
	});

	const champion = await db.contact.create({
		data: { firstName: "Ada", lastName: "Champion", companyId },
		select: { id: true },
	});
	championId = champion.id;

	const colleague = await db.contact.create({
		data: { firstName: "Beau", lastName: "Colleague", companyId },
		select: { id: true },
	});
	colleagueId = colleague.id;

	const outsider = await db.contact.create({
		data: { firstName: "Cass", lastName: "Outsider", companyId: other.id },
		select: { id: true },
	});
	outsiderId = outsider.id;

	const deal = await deals.create({
		name: `Renewal ${suffix}`,
		companyId,
		ownerId: userId,
	});
	dealId = deal.id;
});

afterAll(clean);

describe("bringing a contact onto a deal", () => {
	it("offers the people at the deal's company and nobody else", async () => {
		const options = await deals.contactOptions(dealId);
		const ids = options.map((option) => option.id);

		expect(ids).toContain(championId);
		expect(ids).toContain(colleagueId);
		expect(ids).not.toContain(outsiderId);
	});

	it("attaches with a role and reads back on the deal", async () => {
		await deals.attachContact({
			dealId,
			contactId: championId,
			role: "Champion",
		});

		const deal = await deals.byId(dealId);

		expect(deal.contacts).toHaveLength(1);
		expect(deal.contacts[0]?.id).toBe(championId);
		expect(deal.contacts[0]?.role).toBe("Champion");
	});

	it("stops offering somebody already on it", async () => {
		const options = await deals.contactOptions(dealId);

		expect(options.map((option) => option.id)).not.toContain(championId);
	});

	it("attaching twice keeps the role it already has", async () => {
		await deals.attachContact({ dealId, contactId: championId });

		const deal = await deals.byId(dealId);

		expect(deal.contacts).toHaveLength(1);
		expect(deal.contacts[0]?.role).toBe("Champion");
	});

	it("refuses somebody who works somewhere else", async () => {
		await expect(
			deals.attachContact({ dealId, contactId: outsiderId }),
		).rejects.toThrow(`That contact does not work at People Co ${suffix}.`);
	});

	it("blanks a role rather than storing an empty string", async () => {
		await deals.setContactRole({ dealId, contactId: championId, role: "  " });

		const deal = await deals.byId(dealId);

		expect(deal.contacts[0]?.role).toBeNull();
	});

	it("will not set a role on somebody who is not on the deal", async () => {
		await expect(
			deals.setContactRole({
				dealId,
				contactId: colleagueId,
				role: "Blocker",
			}),
		).rejects.toThrow("That contact is not on this deal.");
	});

	it("takes them off again, leaving the contact in the CRM", async () => {
		await deals.detachContact({ dealId, contactId: championId });

		const deal = await deals.byId(dealId);

		expect(deal.contacts).toHaveLength(0);
		expect(await db.contact.count({ where: { id: championId } })).toBe(1);
	});

	it("says so when they were never on it", async () => {
		await expect(
			deals.detachContact({ dealId, contactId: championId }),
		).rejects.toThrow("That contact is not on this deal.");
	});

	it("rejects enabling auto without an eligible recipient on every field write", async () => {
		await db.fieldDefinition.upsert({
			where: { entity_key: { entity: "DEAL", key: "auto" } },
			create: {
				entity: "DEAL",
				key: "auto",
				label: "Auto",
				type: "CHECKBOX",
				position: 0,
				agentFilled: false,
			},
			update: {},
		});
		const name = `Invalid auto ${suffix}`;
		await expect(
			deals.create({
				name,
				companyId,
				ownerId: userId,
				fields: { auto: true },
			}),
		).rejects.toThrow("Auto requires an eligible deal contact.");
		expect(await db.deal.count({ where: { companyId, name } })).toBe(0);
		await deals.attachContact({
			dealId,
			contactId: championId,
			role: "Not primary contact",
		});
		await expect(
			deals.update(dealId, { fields: { auto: true } }),
		).rejects.toThrow("Auto requires an eligible deal contact.");
		await expect(
			db.$transaction((tx) =>
				fields.applyValues(tx, "DEAL", dealId, { auto: "true" }),
			),
		).rejects.toThrow("Auto requires an eligible deal contact.");
	});

	it("creates an automatic deal with its contacts in one call", async () => {
		const name = `Auto with contact ${suffix}`;
		await expect(
			deals.create({
				name,
				companyId,
				ownerId: userId,
				fields: { auto: true },
				contacts: [{ contactId: colleagueId, role: "Not primary contact" }],
			}),
		).rejects.toThrow("Auto requires an eligible deal contact.");
		await expect(
			deals.create({
				name,
				companyId,
				ownerId: userId,
				contacts: [{ contactId: outsiderId }],
			}),
		).rejects.toThrow("That contact does not work at the deal company.");
		expect(
			dealCreateInput.safeParse({
				name,
				companyId,
				ownerId: userId,
				contacts: [
					{ contactId: colleagueId, role: "Champion" },
					{ contactId: colleagueId },
				],
			}).success,
		).toBe(false);
		expect(await db.deal.count({ where: { companyId, name } })).toBe(0);

		const created = await deals.create({
			name,
			companyId,
			ownerId: userId,
			fields: { auto: true },
			contacts: [{ contactId: colleagueId, role: "Champion" }],
		});
		const detail = await deals.byId(created.id);
		expect(detail.contacts.map(({ id, role }) => ({ id, role }))).toEqual([
			{ id: colleagueId, role: "Champion" },
		]);
		expect(detail.fields.find((field) => field.key === "auto")?.value).toBe(
			true,
		);
		await db.deal.delete({ where: { id: created.id } });
	});

	it("preserves auto until the last eligible recipient is lost", async () => {
		await deals.setContactRole({ dealId, contactId: championId, role: null });
		await deals.attachContact({ dealId, contactId: colleagueId });
		await deals.update(dealId, { fields: { auto: true } });
		await deals.detachContact({ dealId, contactId: colleagueId });
		const auto = async () =>
			(await deals.byId(dealId)).fields.find((field) => field.key === "auto")
				?.value;
		expect(await auto()).toBe(true);
		await deals.setContactRole({
			dealId,
			contactId: championId,
			role: "Not primary contact",
		});
		expect(await auto()).toBe(false);

		await deals.setContactRole({ dealId, contactId: championId, role: null });
		await deals.update(dealId, { fields: { auto: true } });
		await deals.attachContact({
			dealId,
			contactId: championId,
			role: "Not primary contact",
		});
		expect(await auto()).toBe(false);

		await deals.setContactRole({ dealId, contactId: championId, role: null });
		await deals.update(dealId, { fields: { auto: true } });
		await deals.detachContact({ dealId, contactId: championId });
		expect(await auto()).toBe(false);
	});

	it("turns off auto when an ineligible deal is reopened or restored", async () => {
		const createAutoDeal = async () => {
			const deal = await deals.create({
				name: "Return to open",
				companyId,
				ownerId: userId,
			});
			await deals.attachContact({ dealId: deal.id, contactId: championId });
			await deals.update(deal.id, { fields: { auto: true } });
			return deal.id;
		};
		const auto = async (id: string) =>
			(await deals.byId(id)).fields.find((field) => field.key === "auto")
				?.value;

		const closed = await createAutoDeal();
		await deals.setStage({ id: closed, stage: "CLOSED_WON" }, userId);
		await deals.detachContact({ dealId: closed, contactId: championId });
		expect(await auto(closed)).toBe(true);
		await deals.setStage({ id: closed, stage: "ENGAGED" }, userId);
		expect(await auto(closed)).toBe(false);

		const archived = await createAutoDeal();
		await deals.archive(archived);
		await deals.detachContact({ dealId: archived, contactId: championId });
		expect(await auto(archived)).toBe(true);
		await deals.restore(archived);
		expect(await auto(archived)).toBe(false);
	});
});
