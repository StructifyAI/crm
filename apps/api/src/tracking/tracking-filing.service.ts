import { ActivityType, type Db, RecordSource } from "@crm/db";
import type { Touch } from "@crm/db/attribution";
import { liveContactsByEmail } from "@crm/db/contact-email";
import { OPEN_DEAL_STAGES } from "@crm/db/deal-stage";
import {
	CONTACT_CAP_REASON,
	CONTACTS_PER_HOUR,
	contactWindowKey,
	normalizePath,
} from "@crm/db/tracking";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AgentTriggerService } from "../agent/agent-trigger.service";
import { CompanyDirectoryService } from "../companies/company-directory.service";
import { isMachineDomain } from "../companies/domain";
import type { EnvironmentVariables } from "../config/env.validation";
import {
	ActivityStampService,
	activityTime,
} from "../crm/activity-stamp.service";
import {
	intakeContact,
	racedContact,
	suppressionReason,
} from "../crm/contact-intake";
import { normalizeEmail } from "../crm/values";
import { InjectDatabase } from "../database/database.constants";
import { DealsService } from "../deals/deals.service";
import {
	isAutomatedAddress,
	isMachineAddress,
	splitName,
} from "../mailbox/participants";
import { FORM_DEAL } from "./form-deal-config";
import { TrackingCounterService } from "./tracking-counter.service";

type TouchColumns = Record<string, string | Date | null>;

function columns(
	touch: Touch | undefined,
	prefix: "first" | "last",
): TouchColumns {
	if (!touch) return {};

	return {
		[`${prefix}Source`]: touch.source,
		[`${prefix}Medium`]: touch.medium,
		[`${prefix}Campaign`]: touch.campaign,
		[`${prefix}Term`]: touch.term,
		[`${prefix}Content`]: touch.content,
		[`${prefix}Referrer`]: touch.referrer,
		[`${prefix}Landing`]: touch.landing,
		[`${prefix}TouchAt`]: touch.at,
	};
}

export type FilingOutcome =
	| { filed: true; contactId: string }
	| { filed: false; reason: string };

@Injectable()
export class TrackingFilingService {
	private readonly logger = new Logger(TrackingFilingService.name);

	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly counters: TrackingCounterService,
		private readonly companies: CompanyDirectoryService,
		private readonly agent: AgentTriggerService,
		private readonly stamp: ActivityStampService,
		private readonly deals: DealsService,
		private readonly config: ConfigService<EnvironmentVariables, true>,
	) {}

	async file(submission: {
		id: string;
		email: string | null;
		host: string;
		path: string;
		visitorId: string | null;
		name: string | null;
		firstTouch?: Touch;
		lastTouch?: Touch;
	}): Promise<FilingOutcome> {
		const email = normalizeEmail(submission.email ?? "");
		if (!email) return this.skip(submission.id, "No email address");

		if (isMachineAddress(email) || isAutomatedAddress(email)) {
			return this.skip(submission.id, "Not an address a human reads");
		}

		const domain = email.split("@")[1] ?? null;
		if (!domain) return this.skip(submission.id, "No usable domain");

		if (isMachineDomain(domain)) {
			return this.skip(submission.id, "Not a domain a human reads");
		}

		const suppressed = await suppressionReason(this.db, email, domain);
		if (suppressed) return this.skip(submission.id, suppressed);

		const [existing] = await liveContactsByEmail(this.db, [email]);

		if (existing) {
			await this.fileOn(existing.id, submission);
			return { filed: true, contactId: existing.id };
		}

		const window = contactWindowKey();

		if (!(await this.counters.take(window, CONTACTS_PER_HOUR))) {
			return this.skip(submission.id, CONTACT_CAP_REASON);
		}

		const companyId = await this.companies.companyForEmail(email);
		const { firstName, lastName } = splitName(submission.name, "");

		let contact: Awaited<ReturnType<typeof intakeContact>>;
		try {
			contact = await intakeContact(this.agent, {
				firstName,
				lastName,
				email,
				companyId,
				source: RecordSource.TRACKING,
				needsName: !firstName,
				lastActivityAt: new Date(),
			});
			if (!contact) throw new Error("Contact intake returned no result");
		} catch (error) {
			await this.counters.release(window);

			const raced = await racedContact(this.db, error, email);
			if (!raced) throw error;

			await this.fileOn(raced.id, submission);

			return { filed: true, contactId: raced.id };
		}

		if (!contact.created) await this.counters.release(window);
		await this.fileOn(contact.id, submission);

		if (contact.created) {
			await this.agent.contactCreated(
				contact.id,
				`Submitted a form on ${submission.host}`,
			);

			this.logger.log({
				message: "Contact filed from a form submission",
				contactId: contact.id,
				host: submission.host,
			});
		}

		return { filed: true, contactId: contact.id };
	}

	private async fileOn(
		contactId: string,
		submission: {
			id: string;
			path: string;
			visitorId: string | null;
			firstTouch?: Touch;
			lastTouch?: Touch;
		},
	): Promise<void> {
		const claimed = await this.attach(submission.id, contactId, submission);
		if (claimed) await this.openFormDeal(contactId, submission.path);
	}

	private async openFormDeal(contactId: string, path: string): Promise<void> {
		if (!(FORM_DEAL.paths as readonly string[]).includes(normalizePath(path))) {
			return;
		}

		const ownerEmail = this.config
			.get("FORM_DEAL_OWNER_EMAIL", { infer: true })
			?.trim();
		if (!ownerEmail) return;

		const [owner, contact] = await Promise.all([
			this.db.user.findFirst({
				where: { email: { equals: ownerEmail, mode: "insensitive" } },
				select: { id: true },
			}),
			this.db.contact.findUnique({
				where: { id: contactId },
				select: {
					company: {
						select: {
							id: true,
							name: true,
							deals: {
								where: {
									archivedAt: null,
									stage: { in: [...OPEN_DEAL_STAGES] },
								},
								select: { id: true },
								take: 1,
							},
						},
					},
				},
			}),
		]);

		if (!owner) {
			this.logger.warn({
				message: "FORM_DEAL_OWNER_EMAIL matches no user; no deal opened",
			});
			return;
		}

		const company = contact?.company;
		if (!company || company.deals.length > 0) return;

		const deal = await this.deals.create(
			{
				name: `${company.name} - ${FORM_DEAL.nameSuffix}`,
				companyId: company.id,
				ownerId: owner.id,
				stage: FORM_DEAL.stage,
			},
			{ contactId, automatic: false },
		);

		this.logger.log({
			message: "Deal opened from a form submission",
			dealId: deal.id,
			contactId,
		});
	}

	private async attach(
		submissionId: string,
		contactId: string,
		context: {
			visitorId: string | null;
			firstTouch?: Touch;
			lastTouch?: Touch;
		},
	): Promise<boolean> {
		const { visitorId } = context;
		const claimed = await this.db.formSubmission.updateMany({
			where: { id: submissionId, filedAt: null },
			data: { contactId, filedAt: new Date(), skipReason: null },
		});

		if (claimed.count === 0) return false;

		const submission = await this.db.formSubmission.findUniqueOrThrow({
			where: { id: submissionId },
			select: { host: true, path: true },
		});

		const author = await this.author(contactId);

		if (author) {
			const activity = await this.db.activity.create({
				data: {
					type: ActivityType.NOTE,
					subject: `Submitted a form on ${submission.host}`,
					body: `${submission.host}${submission.path}`,
					contactId,
					occurredAt: new Date(),
					createdById: author,
					meta: { automated: true, source: "tracking" },
				},
				select: { createdAt: true, occurredAt: true },
			});

			await this.stamp.touch({ contactId }, activityTime(activity));
		}

		if (!visitorId) return true;

		const first = columns(context.firstTouch, "first");
		const last = columns(context.lastTouch, "last");

		await this.db.trackedVisitor.upsert({
			where: { id: visitorId },
			create: { id: visitorId, contactId, ...first, ...last },
			update: { contactId, ...last },
		});

		return true;
	}

	private async author(contactId: string): Promise<string | null> {
		const contact = await this.db.contact.findUnique({
			where: { id: contactId },
			select: { ownerId: true },
		});

		if (contact?.ownerId) return contact.ownerId;

		const anyUser = await this.db.user.findFirst({ select: { id: true } });

		return anyUser?.id ?? null;
	}

	private async skip(
		submissionId: string,
		reason: string,
	): Promise<FilingOutcome> {
		await this.db.formSubmission.update({
			where: { id: submissionId },
			data: { skipReason: reason },
		});

		return { filed: false, reason };
	}
}
