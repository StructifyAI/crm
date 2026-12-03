import { type Db, RecordSource } from "@crm/db";
import { Injectable } from "@nestjs/common";
import { AgentTriggerService } from "../agent/agent-trigger.service";
import { CompanyDirectoryService } from "../companies/company-directory.service";
import { isMachineDomain } from "../companies/domain";
import {
	intakeContact,
	racedContact,
	suppressionReason,
} from "../crm/contact-intake";
import { normalizeEmail } from "../crm/values";
import { InjectDatabase } from "../database/database.constants";
import { isAutomatedAddress, isMachineAddress } from "../mailbox/participants";

type ResolveContactInput = {
	email: string;
	firstName?: string | null;
	lastName?: string | null;
	mailbox?: string | null;
	reason: string;
	status?: number;
	create: boolean;
};

@Injectable()
export class InstantlyFilingService {
	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly companies: CompanyDirectoryService,
		private readonly agent: AgentTriggerService,
	) {}

	async resolveContact(
		input: ResolveContactInput,
	): Promise<{ id: string; created: boolean; ownerId: string | null } | null> {
		const email = normalizeEmail(input.email);
		if (!email || isMachineAddress(email) || isAutomatedAddress(email))
			return null;
		const domain = email.split("@")[1] ?? "";
		if (!domain || isMachineDomain(domain)) return null;
		const suppressed = await suppressionReason(this.db, email, domain);
		if (suppressed) return null;
		const mailbox = input.mailbox
			? await this.db.instantlyMailbox.findUnique({
					where: { emailAccount: input.mailbox.trim().toLowerCase() },
					select: { ownerId: true },
				})
			: null;
		const create = input.create && input.status !== -1;
		const companyId = await this.companies.companyForEmail(email, {
			ownerId: mailbox?.ownerId,
			create,
		});
		const firstName = input.firstName?.trim() ?? "";
		try {
			const contact = await intakeContact(this.agent, {
				email,
				firstName,
				lastName: input.lastName?.trim() || null,
				companyId,
				ownerId: mailbox?.ownerId ?? null,
				source: RecordSource.INSTANTLY,
				needsName: !firstName,
				bouncedEmail: input.status === -1,
				createIfUnmatched: create,
				lastActivityAt: new Date(),
			});
			if (!contact) return null;
			if (contact.created)
				await this.agent.contactCreated(contact.id, input.reason);
			return {
				id: contact.id,
				created: contact.created,
				ownerId: contact.ownerId,
			};
		} catch (error) {
			const raced = await racedContact(this.db, error, email);
			if (!raced) throw error;
			return { id: raced.id, created: false, ownerId: raced.ownerId };
		}
	}
}
