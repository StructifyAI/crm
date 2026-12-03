import { type Db, Prisma } from "@crm/db";
import { SETTINGS_ID } from "@crm/db/settings";
import type {
	InstantlyCampaign,
	InstantlyLead,
} from "@crm/validation/instantly-api";
import { Injectable } from "@nestjs/common";
import { InjectDatabase } from "../database/database.constants";
import { INSTANTLY } from "./instantly-config";
import { InstantlyFilingService } from "./instantly-filing.service";

@Injectable()
export class InstantlySyncService {
	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly filing: InstantlyFilingService,
	) {}

	async fileLeads(
		campaign: InstantlyCampaign,
		leads: InstantlyLead[],
	): Promise<{ leads: number; matched: number }> {
		const mailboxes = [
			...new Set(
				campaign.email_list.map((email) => email.trim().toLowerCase()),
			),
		];
		for (const emailAccount of mailboxes) {
			await this.db.instantlyMailbox.upsert({
				where: { emailAccount },
				create: { emailAccount },
				update: {},
			});
		}
		const mailboxOwners = await this.db.instantlyMailbox.findMany({
			where: { emailAccount: { in: mailboxes } },
			select: { emailAccount: true, ownerId: true },
		});
		const owners = new Set(
			mailboxOwners.flatMap((row) => (row.ownerId ? [row.ownerId] : [])),
		);
		const campaignOwnerId = owners.size === 1 ? [...owners][0] : null;
		if (campaignOwnerId) {
			await this.db.instantlyMailbox.updateMany({
				where: { emailAccount: { in: mailboxes }, ownerId: null },
				data: { ownerId: campaignOwnerId },
			});
		}
		const ownerByMailbox = new Map(
			mailboxOwners.map((row) => [
				row.emailAccount,
				row.ownerId ?? campaignOwnerId,
			]),
		);
		let matched = 0;
		for (const lead of leads) {
			if (await this.fileLead(campaign, lead, ownerByMailbox, campaignOwnerId))
				matched += 1;
		}
		return { leads: leads.length, matched };
	}

	async prune(before: Date): Promise<{ removed: number }> {
		const { count } = await this.db.instantlyCampaignLead.deleteMany({
			where: { updatedAt: { lt: before } },
		});
		await this.db.appSetting.upsert({
			where: { id: SETTINGS_ID },
			create: { id: SETTINGS_ID, instantlyLastSyncAt: new Date() },
			update: {
				instantlyLastSyncAt: new Date(),
				instantlySyncError: null,
				instantlySyncResume: Prisma.JsonNull,
			},
		});
		return { removed: count };
	}

	private async fileLead(
		campaign: InstantlyCampaign,
		lead: InstantlyLead,
		ownerByMailbox: Map<string, string | null | undefined>,
		campaignOwnerId: string | null | undefined,
	): Promise<boolean> {
		const lastStep = lead.status_summary?.lastStep;
		const resolved = await this.filing.resolveContact({
			email: lead.email,
			firstName: lead.first_name,
			lastName: lead.last_name,
			mailbox: lastStep?.from ?? null,
			reason: "Enrolled in an Instantly campaign",
			status: lead.status,
			create: false,
		});
		if (!resolved) {
			await this.db.instantlyCampaignLead.updateMany({
				where: { leadId: lead.id },
				data: { updatedAt: new Date() },
			});
			return false;
		}

		const mailboxOwner = lastStep?.from
			? ownerByMailbox.get(lastStep.from.trim().toLowerCase())
			: null;
		const candidateOwnerId = mailboxOwner ?? campaignOwnerId;
		if (resolved.ownerId === null && candidateOwnerId) {
			await this.db.contact.update({
				where: { id: resolved.id },
				data: { ownerId: candidateOwnerId },
			});
		}

		const stepIndex = stepIndexFrom(lastStep?.stepID);
		const stepCount = campaign.sequences?.[0]?.steps?.length ?? null;
		const lastContactAt = lead.timestamp_last_contact
			? new Date(lead.timestamp_last_contact)
			: null;
		const nextContactAt = nextContact(
			lead.status,
			lastContactAt,
			stepIndex,
			stepCount,
			campaign.sequences?.[0]?.steps?.[stepIndex === null ? -1 : stepIndex + 1]
				?.delay,
		);
		const fields = {
			contactId: resolved.id,
			campaignId: campaign.id,
			campaignName: campaign.name,
			status: lead.status,
			interestStatus: lead.lt_interest_status ?? null,
			replyCount: lead.email_reply_count,
			stepIndex,
			stepCount,
			sendingMailbox: lastStep?.from ?? null,
			lastContactAt,
			nextContactAt,
		};
		const upsert = () =>
			this.db.instantlyCampaignLead.upsert({
				where: { leadId: lead.id },
				create: { leadId: lead.id, ...fields },
				update: fields,
			});
		try {
			await upsert();
		} catch (error) {
			if (
				!(error instanceof Prisma.PrismaClientKnownRequestError) ||
				error.code !== "P2002"
			)
				throw error;
			// A merged contact can still hold another Instantly lead's row for this campaign.
			await this.db.instantlyCampaignLead.deleteMany({
				where: {
					contactId: resolved.id,
					campaignId: campaign.id,
					leadId: { not: lead.id },
				},
			});
			await upsert();
		}
		return true;
	}
}

function stepIndexFrom(stepId?: string): number | null {
	const parts = stepId?.split("_");
	const value = parts?.[1];
	if (!value || !/^\d+$/.test(value)) return null;
	return Number(value);
}

function nextContact(
	status: number,
	lastContactAt: Date | null,
	stepIndex: number | null,
	stepCount: number | null,
	delay: number | undefined,
): Date | null {
	if (
		status !== 1 ||
		!lastContactAt ||
		stepIndex === null ||
		stepCount === null ||
		stepIndex + 1 >= stepCount ||
		delay === undefined
	) {
		return null;
	}
	return new Date(lastContactAt.getTime() + delay * INSTANTLY.sync.dayMs);
}
