import {
	ActivityType,
	type Db,
	EmailClassification,
	EmailDirection,
	type MailboxSyncModel as MailboxSync,
	type Prisma,
	Prisma as PrismaNamespace,
	RecordSource,
} from "@crm/db";
import { Injectable, Logger } from "@nestjs/common";
import { ContactEventsService } from "../contact-events/contact-events.service";
import {
	ActivityStampService,
	type ActivityTarget,
	activityTime,
} from "../crm/activity-stamp.service";
import { InjectDatabase } from "../database/database.constants";
import {
	addressedIn,
	correspondenceSpan,
	sentByTeammate,
} from "./correspondence";
import type { Deadline } from "./deadline";
import { DealLinkService, type DealLinkTarget } from "./deal-link.service";
import { EmailClassificationService } from "./email-classification.service";
import { EmailTriageService } from "./email-triage.service";
import type { SyncSource } from "./mailbox.constants";
import { MAILBOX_TRIAGE } from "./mailbox-config";
import {
	MailboxMatchService,
	type MatchContext,
	type MatchRequest,
	type MatchResult,
} from "./mailbox-match.service";
import { isWarmupMessage, snippetOf } from "./message-text";
import { type Participant, workDomain } from "./participants";

export type IncomingMessage = {
	rfcMessageId: string;
	rootId: string;
	subject: string | null;
	from: Participant;
	recipients: { email: string; name: string | null; kind: "to" | "cc" }[];
	body: string;
	transcript: string;
	sentAt: Date;
	gmailMessageId?: string | null;
	outlookMessageId?: string | null;
	outlookWebLink?: string | null;
};

export type WriteContext = MatchContext & {
	deadline: Deadline;
	teammates: ReadonlySet<string>;
	linking: Promise<void>[];
};

@Injectable()
export class ThreadWriterService {
	private readonly logger = new Logger(ThreadWriterService.name);

	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly match: MailboxMatchService,
		private readonly stamp: ActivityStampService,
		private readonly triage: EmailTriageService,
		private readonly deals: DealLinkService,
		private readonly classification: EmailClassificationService,
		private readonly contactEvents: ContactEventsService,
	) {}

	async context(deadline: Deadline): Promise<WriteContext> {
		const [internal, suppressedDomains, suppressedEmails] = await Promise.all([
			this.match.internalIdentity(),
			this.match.suppressedDomains(),
			this.match.suppressedEmails(),
		]);

		return {
			ourAddresses: internal.addresses,
			ourDomains: internal.domains,
			suppressedDomains,
			suppressedEmails,
			teammates: internal.users,
			deadline,
			linking: [],
		};
	}

	async drain(context: WriteContext): Promise<void> {
		await Promise.all(context.linking);
	}

	async store(
		row: MailboxSync,
		options: { mailbox: string; origin: SyncSource },
		parsed: IncomingMessage,
		context: WriteContext,
	): Promise<boolean> {
		const existing = await this.db.emailMessage.findUnique({
			where: { rfcMessageId: parsed.rfcMessageId },
			select: {
				id: true,
				threadId: true,
				thread: {
					select: {
						companyId: true,
						contactId: true,
						company: { select: { domain: true } },
						activity: { select: { id: true, dealId: true } },
					},
				},
			},
		});
		if (
			existing?.thread.activity &&
			existing.thread.companyId &&
			existing.thread.contactId
		)
			return false;

		const repair = existing !== null;
		const participants = [parsed.from, ...parsed.recipients];
		const outbound =
			parsed.from.email === options.mailbox ||
			sentByTeammate(parsed.from.email, parsed.recipients, context);

		const thread = existing
			? {
					id: existing.threadId,
					companyId: existing.thread.companyId,
					contactId: existing.thread.contactId,
					company: existing.thread.company,
					activity: existing.thread.activity,
				}
			: await this.db.emailThread.findUnique({
					where: { rootMessageId: parsed.rootId },
					select: {
						id: true,
						companyId: true,
						contactId: true,
						company: { select: { domain: true } },
						activity: { select: { dealId: true } },
					},
				});

		let companyId = thread?.companyId ?? null;
		let contactId = thread?.contactId ?? null;
		const dealId = thread?.activity?.dealId ?? null;
		let companyDomain = thread?.company?.domain ?? null;

		const warmup = isWarmupMessage(parsed.body);

		if (!thread || !companyId || !contactId) {
			const allowCreate =
				!thread &&
				!warmup &&
				row.autoCreate &&
				(outbound ||
					(await this.hasOutboundInThread(parsed.rootId, options.mailbox)));

			const match = await this.resolve(
				{
					participants,
					allowCreate,
					source: RecordSource.EMAIL,
					ownerId: row.userId,
				},
				context,
				parsed,
				outbound,
			);

			if (!thread) {
				companyId = match.companyId;
				contactId = match.contactId;
				companyDomain = match.domain;

				if (!companyId && !contactId) {
					return false;
				}
			} else if (!companyId) {
				if (contactId === null || match.contactId === contactId) {
					companyId = match.companyId;
					contactId = contactId ?? match.contactId;
					if (companyId) companyDomain = companyDomain ?? match.domain;
				}
			} else if (!contactId && match.companyId === companyId) {
				contactId = match.contactId;
			}
		}

		const addressed = thread
			? addressedIn(
					await this.db.emailMessage.findMany({
						where: { threadId: thread.id },
						select: { recipients: true },
					}),
				)
			: new Set<string>();
		const classification = warmup
			? EmailClassification.AUTOMATED
			: await this.classification.classify(
					{
						direction: outbound
							? EmailDirection.OUTBOUND
							: EmailDirection.INBOUND,
						fromEmail: parsed.from.email,
						companyId,
						contactId,
						dealId,
						companyDomain,
					},
					context,
					addressed,
				);
		const correspondence =
			!warmup &&
			(outbound ||
				(await this.match.corresponds(parsed.from, context, addressed)));

		let stored: {
			threadId: string;
			messageId: string;
			occurredAt: Date | null;
			flippedMessageIds: string[];
		};

		try {
			stored = await this.db.$transaction(async (tx) => {
				const record = existing
					? { id: existing.threadId }
					: await tx.emailThread.upsert({
							where: { rootMessageId: parsed.rootId },
							create: {
								rootMessageId: parsed.rootId,
								subject: parsed.subject,
								companyId,
								contactId,
								firstMessageAt: parsed.sentAt,
								lastMessageAt: parsed.sentAt,
								messageCount: 0,
							},
							update: {},
							select: { id: true },
						});

				const flippedMessageIds: string[] = [];
				const message = !repair
					? await tx.emailMessage.create({
							data: {
								threadId: record.id,
								rfcMessageId: parsed.rfcMessageId,
								syncedByUserId: row.userId,
								gmailMessageId: parsed.gmailMessageId ?? null,
								outlookMessageId: parsed.outlookMessageId ?? null,
								outlookWebLink: parsed.outlookWebLink ?? null,
								direction: outbound
									? EmailDirection.OUTBOUND
									: EmailDirection.INBOUND,
								correspondence,
								classification,
								fromEmail: parsed.from.email,
								fromName: parsed.from.name,
								recipients: parsed.recipients,
								subject: parsed.subject,
								snippet: snippetOf(parsed.body),
								body: parsed.body || null,
								sentAt: parsed.sentAt,
							},
							select: { id: true },
						})
					: await tx.emailMessage.update({
							where: { id: existing.id },
							data: { correspondence, classification },
							select: { id: true },
						});
				if (!repair && correspondence) {
					const addressedNow = parsed.recipients
						.map((person) => person.email.toLowerCase())
						.filter((email) => {
							const domain = workDomain(email);
							return (
								!context.suppressedEmails.has(email) &&
								!(domain && context.suppressedDomains.has(domain))
							);
						});
					if (addressedNow.length > 0) {
						const earlierMessages = await tx.emailMessage.findMany({
							where: {
								threadId: record.id,
								correspondence: false,
								fromEmail: {
									in: addressedNow,
									mode: "insensitive",
								},
							},
							select: { id: true, classification: true },
						});
						if (earlierMessages.length > 0) {
							await tx.emailMessage.updateMany({
								where: {
									id: { in: earlierMessages.map(({ id }) => id) },
								},
								data: { correspondence: true },
							});
							flippedMessageIds.push(
								...earlierMessages
									.filter(
										({ classification: previous }) =>
											previous === EmailClassification.UNKNOWN ||
											previous === EmailClassification.AUTOMATED,
									)
									.map(({ id }) => id),
							);
							if (flippedMessageIds.length > 0) {
								await tx.emailMessage.updateMany({
									where: { id: { in: flippedMessageIds } },
									data: { classification: EmailClassification.THEIRS },
								});
							}
						}
					}
				}

				const span = await correspondenceSpan(tx, record.id);
				if (!span) {
					return {
						threadId: record.id,
						messageId: message.id,
						occurredAt: null,
						flippedMessageIds,
					};
				}

				const data: Prisma.EmailThreadUncheckedUpdateInput = {
					messageCount: span.messageCount,
					firstMessageAt: span.firstMessageAt,
					lastMessageAt: span.lastMessageAt,
				};

				if (companyId) data.companyId = companyId;
				if (contactId) data.contactId = contactId;
				if (correspondence && parsed.sentAt <= span.firstMessageAt) {
					data.subject = parsed.subject;
				}

				await tx.emailThread.update({ where: { id: record.id }, data });

				if (!correspondence) {
					return {
						threadId: record.id,
						messageId: message.id,
						occurredAt: null,
						flippedMessageIds,
					};
				}

				const occurredAt = await this.project(tx, record.id, row.userId, {
					subject: parsed.subject ?? "(no subject)",
					snippet: snippetOf(parsed.body),
					lastMessageAt: span.lastMessageAt,
					companyId,
					contactId,
					origin: options.origin,
				});

				return {
					threadId: record.id,
					messageId: message.id,
					occurredAt,
					flippedMessageIds,
				};
			});
		} catch (error) {
			if (await this.storedElsewhere(error, parsed.rfcMessageId)) return false;
			throw error;
		}

		await this.contactEvents.recordMessage(stored.messageId);
		for (const messageId of stored.flippedMessageIds) {
			await this.contactEvents.recordMessage(messageId);
		}

		if (
			!stored.occurredAt ||
			(classification !== EmailClassification.OURS &&
				classification !== EmailClassification.THEIRS)
		) {
			return !repair;
		}

		await this.touch(
			{ companyId, contactId, dealId },
			stored.occurredAt,
			parsed.rfcMessageId,
		);
		context.linking.push(
			this.attachDeal(stored.threadId, { companyId, contactId }, context),
		);

		return !repair;
	}

	private async attachDeal(
		threadId: string,
		target: DealLinkTarget,
		context: WriteContext,
	): Promise<void> {
		try {
			await this.deals.attach(threadId, target, context.deadline);
		} catch (error) {
			this.logger.error(
				{
					message: "An email was stored but could not be linked to a deal",
					threadId,
					...target,
				},
				error instanceof Error ? error.stack : String(error),
			);
		}
	}

	private async storedElsewhere(
		cause: unknown,
		rfcMessageId: string,
	): Promise<boolean> {
		const duplicate =
			cause instanceof PrismaNamespace.PrismaClientKnownRequestError &&
			cause.code === "P2002";
		if (!duplicate) return false;

		const winner = await this.db.emailMessage.findFirst({
			where: { rfcMessageId, thread: { activity: { isNot: null } } },
			select: { id: true },
		});

		return winner !== null;
	}

	private async touch(
		target: ActivityTarget,
		at: Date,
		rfcMessageId: string,
	): Promise<void> {
		try {
			await this.stamp.touch(target, at);
		} catch (error) {
			this.logger.error(
				{
					message: "An email was stored but its activity stamps were not moved",
					rfcMessageId,
					...target,
				},
				error instanceof Error ? error.stack : String(error),
			);
		}
	}

	private async resolve(
		request: MatchRequest,
		context: WriteContext,
		parsed: IncomingMessage,
		outbound: boolean,
	): Promise<MatchResult> {
		const known = await this.match.resolve(
			{ ...request, allowCreate: false },
			context,
		);

		if (!request.allowCreate || known.contactId) return known;
		if (known.companyId) return this.match.resolve(request, context);
		if (!known.domain) return known;

		const answer = await this.triage.assess(
			{
				direction: outbound ? "outbound" : "inbound",
				subject: parsed.subject,
				from: parsed.from,
				recipients: parsed.recipients.map((person) => ({
					email: person.email,
					name: person.name,
				})),
				body: parsed.transcript,
			},
			context.deadline,
		);

		if (answer.verdict !== "spam") {
			return this.match.resolve(request, context);
		}

		const externalDomains = new Set(
			known.external.map((person) => workDomain(person.email)),
		);

		if (externalDomains.size === 1) {
			await this.match.suppress(
				known.domain,
				`${MAILBOX_TRIAGE.suppressionReasonPrefix}: ${answer.category}. ${answer.reason}`,
				context,
			);
		}

		this.logger.log({
			message:
				"Mailbox sync skipped a message whose counterparty is not a deal",
			category: answer.category,
			outbound,
		});

		return { ...known, companyId: null, contactId: null };
	}

	private async hasOutboundInThread(
		rootMessageId: string,
		mailbox: string,
	): Promise<boolean> {
		const found = await this.db.emailMessage.findFirst({
			where: {
				thread: { rootMessageId },
				fromEmail: mailbox,
			},
			select: { id: true },
		});

		return found !== null;
	}

	private async project(
		tx: Prisma.TransactionClient,
		emailThreadId: string,
		userId: string,
		summary: {
			subject: string;
			snippet: string | null;
			lastMessageAt: Date;
			companyId: string | null;
			contactId: string | null;
			origin: SyncSource;
		},
	): Promise<Date> {
		const existing = await tx.activity.findUnique({
			where: { emailThreadId },
			select: { companyId: true, contactId: true },
		});
		const update: Prisma.ActivityUncheckedUpdateInput = {
			body: summary.snippet,
			occurredAt: summary.lastMessageAt,
		};
		if (summary.companyId && !existing?.companyId)
			update.companyId = summary.companyId;
		if (summary.contactId && !existing?.contactId)
			update.contactId = summary.contactId;

		const activity = await tx.activity.upsert({
			where: { emailThreadId },
			create: {
				type: ActivityType.EMAIL,
				subject: summary.subject,
				body: summary.snippet,
				occurredAt: summary.lastMessageAt,
				companyId: summary.companyId,
				contactId: summary.contactId,
				createdById: userId,
				emailThreadId,
				meta: { synced: true, source: summary.origin },
			},
			update,
			select: { occurredAt: true, createdAt: true },
		});

		return activityTime(activity);
	}
}
