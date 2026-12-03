import {
	type Db,
	GoogleSyncStatus,
	type MailboxSyncModel as MailboxSync,
} from "@crm/db";
import { Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { InjectDatabase } from "../database/database.constants";
import { type Deadline, deadlineIn, overdue } from "../mailbox/deadline";
import {
	GMAIL_BACKFILL,
	MAILBOX_RECONCILE,
	SYNC_TICK,
} from "../mailbox/mailbox-config";
import { MailboxTokenService } from "../mailbox/mailbox-token.service";
import {
	normaliseMessageId,
	stripQuotedHistory,
} from "../mailbox/message-text";
import { parseAddress, parseAddressList } from "../mailbox/participants";
import { SyncStateService } from "../mailbox/sync-state.service";
import {
	type IncomingMessage,
	ThreadWriterService,
} from "../mailbox/thread-writer.service";
import { TokenSession } from "../mailbox/token-session";
import {
	GmailClient,
	type GmailMessage,
	type HistoryList,
} from "./gmail.client";
import {
	type GmailHeader,
	header,
	plainTextBody,
	rootMessageId,
} from "./gmail-mime";

const MAX_MESSAGES_PER_TICK = 120;

const BACKFILL_CURSOR_PREFIX = "backfill:";

function historyCursor(
	history: HistoryList,
	finished: ReadonlySet<string>,
	startHistoryId: string,
): string {
	let last: string | undefined;
	let stopped = false;

	for (const entry of history.history ?? []) {
		const ids = (entry.messagesAdded ?? [])
			.map((added) => added.message?.id)
			.filter((id): id is string => Boolean(id));

		if (!ids.every((id) => finished.has(id))) {
			stopped = true;
			break;
		}

		if (entry.id) last = entry.id;
	}

	if (stopped || history.nextPageToken) return last ?? startHistoryId;
	return history.historyId ?? startHistoryId;
}

type BackfillCursor = {
	historyId: string;
	before: Date;
	pageToken: string | null;
};

export function encodeBackfillCursor(cursor: BackfillCursor): string {
	return [
		BACKFILL_CURSOR_PREFIX + cursor.historyId,
		cursor.before.getTime(),
		cursor.pageToken ?? "",
	].join(":");
}

export function decodeBackfillCursor(
	cursor: string | null,
): BackfillCursor | null {
	if (!cursor?.startsWith(BACKFILL_CURSOR_PREFIX)) return null;

	const [historyId, before, ...rest] = cursor
		.slice(BACKFILL_CURSOR_PREFIX.length)
		.split(":");
	const at = new Date(Number(before));
	if (!historyId || Number.isNaN(at.getTime())) return null;

	const pageToken = rest.join(":");
	return { historyId, before: at, pageToken: pageToken || null };
}

const reconcileCursorSchema = z.object({
	after: z.string().datetime(),
	before: z.string().datetime(),
	pageToken: z.string().nullable(),
	skip: z.array(z.string()).default([]),
});

type ReconcileCursor = z.infer<typeof reconcileCursorSchema>;

function encodeReconcileCursor(cursor: ReconcileCursor): string {
	return JSON.stringify(cursor);
}

function decodeReconcileCursor(value: string | null): ReconcileCursor | null {
	if (!value) return null;

	try {
		return reconcileCursorSchema.parse(JSON.parse(value));
	} catch {
		return null;
	}
}

export type GmailSyncOutcome = {
	source: "gmail";
	userId: string;
	status: "synced" | "skipped" | "reconnect" | "rate-limited" | "failed";
	messagesWritten?: number;
	threadsTouched?: number;
	reason?: string;
};

@Injectable()
export class GmailSyncService {
	private readonly logger = new Logger(GmailSyncService.name);

	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly gmail: GmailClient,
		private readonly tokens: MailboxTokenService,
		private readonly state: SyncStateService,
		private readonly threads: ThreadWriterService,
	) {}

	async sync(row: MailboxSync, deadline: Deadline): Promise<GmailSyncOutcome> {
		const token = await this.tokens.accessTokenFor(row.userId, "gmail");

		if (token.outcome === "not-connected") {
			return {
				source: "gmail",
				userId: row.userId,
				status: "skipped",
				reason: token.reason,
			};
		}

		if (token.outcome === "needs-reconnect") {
			await this.state.markNeedsReconnect(row.id, token.reason);
			return {
				source: "gmail",
				userId: row.userId,
				status: "reconnect",
				reason: token.reason,
			};
		}

		await this.state.markRunning(row.id);

		const session = new TokenSession(
			this.tokens,
			row.userId,
			"gmail",
			token.accessToken,
		);
		const profile = await session.call((accessToken) =>
			this.gmail.profile(accessToken),
		);
		if (profile.outcome !== "ok") {
			return this.handleFailure(row, profile);
		}

		const mailbox = profile.data.emailAddress?.toLowerCase() ?? null;
		if (!mailbox) {
			await this.state.markFailed(row.id, "Gmail returned no mailbox address.");
			return {
				source: "gmail",
				userId: row.userId,
				status: "failed",
				reason: "No mailbox address.",
			};
		}

		if (!row.cursor) {
			return this.start(
				row,
				session,
				mailbox,
				profile.data.historyId ?? null,
				deadline,
			);
		}

		if (!row.cursor.startsWith(BACKFILL_CURSOR_PREFIX)) {
			return this.incremental(row, session, mailbox, row.cursor, deadline);
		}

		const backfill = decodeBackfillCursor(row.cursor);
		if (!backfill) {
			await this.state.clearCursor(row.id, "Backfill cursor was malformed.");
			return {
				source: "gmail",
				userId: row.userId,
				status: "synced",
				reason: "Cursor reset; restarting backfill.",
			};
		}

		return this.backfill(row, session, mailbox, backfill, deadline);
	}

	async reconcile(
		row: MailboxSync,
		deadline: Deadline,
	): Promise<GmailSyncOutcome> {
		const token = await this.tokens.accessTokenFor(row.userId, "gmail");

		if (token.outcome === "not-connected") {
			return {
				source: "gmail",
				userId: row.userId,
				status: "skipped",
				reason: token.reason,
			};
		}

		if (token.outcome === "needs-reconnect") {
			await this.state.markNeedsReconnect(row.id, token.reason);
			return {
				source: "gmail",
				userId: row.userId,
				status: "reconnect",
				reason: token.reason,
			};
		}

		if (!row.cursor || row.cursor.startsWith(BACKFILL_CURSOR_PREFIX)) {
			return {
				source: "gmail",
				userId: row.userId,
				status: "skipped",
				reason: "Gmail is not on the incremental cursor.",
			};
		}

		const session = new TokenSession(
			this.tokens,
			row.userId,
			"gmail",
			token.accessToken,
		);
		const profile = await session.call((accessToken) =>
			this.gmail.profile(accessToken),
		);
		if (profile.outcome !== "ok") {
			return this.handleFailure(row, profile);
		}

		const mailbox = profile.data.emailAddress?.toLowerCase() ?? null;
		if (!mailbox) {
			await this.state.markFailed(row.id, "Gmail returned no mailbox address.");
			return {
				source: "gmail",
				userId: row.userId,
				status: "failed",
				reason: "No mailbox address.",
			};
		}

		const resumed = decodeReconcileCursor(row.reconcileCursor);
		const now = new Date();
		let cursor: ReconcileCursor = resumed ?? {
			after: new Date(
				now.getTime() - MAILBOX_RECONCILE.gmailWindowMs,
			).toISOString(),
			before: now.toISOString(),
			pageToken: null,
			skip: [],
		};

		if (!resumed) {
			await this.state.saveReconcileCursor(
				row.id,
				encodeReconcileCursor(cursor),
			);
		}

		let written = 0;
		let listed = 0;

		while (!overdue(deadline)) {
			const page = await session.call((accessToken) =>
				this.gmail.listMessages(accessToken, {
					after: new Date(cursor.after),
					before: new Date(cursor.before),
					pageToken: cursor.pageToken ?? undefined,
					maxResults: GMAIL_BACKFILL.pageSize,
				}),
			);

			if (page.outcome !== "ok") {
				return this.handleFailure(row, page);
			}

			const ids = (page.data.messages ?? [])
				.map((message) => message.id)
				.filter((id): id is string => Boolean(id));
			listed += ids.length;

			const batch = await this.ingest(
				row,
				session,
				mailbox,
				ids,
				deadline,
				new Set(cursor.skip),
				true,
			);
			written += batch.written;

			if (batch.unauthorized) {
				return this.handleFailure(row, {
					outcome: "unauthorized",
					reason: batch.unauthorized,
				});
			}

			const pageComplete = ids.every((id) => batch.finished.has(id));
			const nextPageToken = page.data.nextPageToken ?? null;

			if (!pageComplete || batch.remaining > 0) {
				cursor = { ...cursor, skip: [...batch.finished] };
				await this.state.saveReconcileCursor(
					row.id,
					encodeReconcileCursor(cursor),
				);
				await this.state.release(row.id);
				this.logger.log({
					message: "Gmail reconciliation in progress",
					userId: row.userId,
					listed,
					messagesWritten: written,
				});
				return {
					source: "gmail",
					userId: row.userId,
					status: "synced",
					messagesWritten: written,
					reason: "Reconciliation in progress.",
				};
			}

			if (!nextPageToken) {
				await this.state.markReconciled(row.id);
				this.logger.log({
					message: "Gmail reconciliation",
					userId: row.userId,
					listed,
					messagesWritten: written,
				});
				return {
					source: "gmail",
					userId: row.userId,
					status: "synced",
					messagesWritten: written,
				};
			}

			cursor = { ...cursor, pageToken: nextPageToken, skip: [] };
			await this.state.saveReconcileCursor(
				row.id,
				encodeReconcileCursor(cursor),
			);
		}

		await this.state.saveReconcileCursor(row.id, encodeReconcileCursor(cursor));
		await this.state.release(row.id);

		this.logger.log({
			message: "Gmail reconciliation in progress",
			userId: row.userId,
			listed,
			messagesWritten: written,
		});

		return {
			source: "gmail",
			userId: row.userId,
			status: "synced",
			messagesWritten: written,
			reason: "Reconciliation in progress.",
		};
	}

	private async start(
		row: MailboxSync,
		session: TokenSession,
		mailbox: string,
		historyId: string | null,
		deadline: Deadline,
	): Promise<GmailSyncOutcome> {
		if (!historyId) {
			await this.state.markFailed(row.id, "Gmail returned no historyId.");
			return {
				source: "gmail",
				userId: row.userId,
				status: "failed",
				reason: "No historyId to start from.",
			};
		}

		const cursor: BackfillCursor = {
			historyId,
			before: new Date(),
			pageToken: null,
		};

		await this.state.settle(row.id, {
			cursor: encodeBackfillCursor(cursor),
			status: GoogleSyncStatus.RUNNING,
		});

		this.logger.log({
			message: "Gmail sync started — backfilling recent mail",
			userId: row.userId,
			windowDays: GMAIL_BACKFILL.windowDays,
		});

		return this.backfill(row, session, mailbox, cursor, deadline);
	}

	private async backfill(
		row: MailboxSync,
		session: TokenSession,
		mailbox: string,
		cursor: BackfillCursor,
		deadline: Deadline,
	): Promise<GmailSyncOutcome> {
		const page = await session.call((accessToken) =>
			this.gmail.listMessages(accessToken, {
				after: new Date(cursor.before.getTime() - GMAIL_BACKFILL.windowMs),
				before: cursor.before,
				pageToken: cursor.pageToken ?? undefined,
				maxResults: GMAIL_BACKFILL.pageSize,
			}),
		);

		if (page.outcome !== "ok") {
			return this.handleFailure(row, page);
		}

		const ids = (page.data.messages ?? [])
			.map((message) => message.id)
			.filter((id): id is string => Boolean(id));

		const { written, remaining, unauthorized } = await this.ingest(
			row,
			session,
			mailbox,
			ids,
			deadline,
		);

		if (unauthorized) {
			return this.handleFailure(row, {
				outcome: "unauthorized",
				reason: unauthorized,
			});
		}

		const nextPageToken = page.data.nextPageToken ?? null;
		const done = remaining === 0 && !nextPageToken;

		await this.state.settle(row.id, {
			cursor: done
				? cursor.historyId
				: encodeBackfillCursor({
						...cursor,
						pageToken: remaining > 0 ? cursor.pageToken : nextPageToken,
					}),
			status: GoogleSyncStatus.RUNNING,
		});

		this.logger.log({
			message: done
				? "Gmail backfill complete — watching for new mail"
				: "Gmail backfill page",
			userId: row.userId,
			messagesWritten: written,
			remaining,
		});

		return {
			source: "gmail",
			userId: row.userId,
			status: "synced",
			messagesWritten: written,
			reason: done ? undefined : "Backfill in progress.",
		};
	}

	private async incremental(
		row: MailboxSync,
		session: TokenSession,
		mailbox: string,
		startHistoryId: string,
		deadline: Deadline,
	): Promise<GmailSyncOutcome> {
		const history = await session.call((accessToken) =>
			this.gmail.listHistory(accessToken, { startHistoryId }),
		);

		if (history.outcome === "cursor-invalid") {
			await this.state.clearCursor(row.id, history.reason);

			return {
				source: "gmail",
				userId: row.userId,
				status: "synced",
				reason: "History expired; resuming from now.",
			};
		}

		if (history.outcome !== "ok") {
			return this.handleFailure(row, history);
		}

		const ids: string[] = [];
		const seen = new Set<string>();
		for (const entry of history.data.history ?? []) {
			for (const added of entry.messagesAdded ?? []) {
				const id = added.message?.id;
				if (id && !seen.has(id)) {
					seen.add(id);
					ids.push(id);
				}
			}
		}

		const { written, finished, unauthorized } = await this.ingest(
			row,
			session,
			mailbox,
			ids,
			deadline,
		);

		if (unauthorized) {
			return this.handleFailure(row, {
				outcome: "unauthorized",
				reason: unauthorized,
			});
		}

		const remaining = ids.filter((id) => !finished.has(id)).length;

		await this.state.settle(row.id, {
			cursor: historyCursor(history.data, finished, startHistoryId),
			status: GoogleSyncStatus.RUNNING,
		});

		if (written > 0 || remaining > 0) {
			this.logger.log({
				message: "Gmail incremental sync",
				userId: row.userId,
				messagesWritten: written,
				remaining,
			});
		}

		return {
			source: "gmail",
			userId: row.userId,
			status: "synced",
			messagesWritten: written,
		};
	}

	private async ingest(
		row: MailboxSync,
		session: TokenSession,
		mailbox: string,
		ids: readonly string[],
		deadline: Deadline,
		skip: ReadonlySet<string> = new Set(),
		repairUnlinked = false,
	): Promise<{
		written: number;
		remaining: number;
		finished: Set<string>;
		unauthorized?: string;
	}> {
		if (ids.length === 0)
			return { written: 0, remaining: 0, finished: new Set() };

		const alreadyHave = await this.db.emailMessage.findMany({
			where: { gmailMessageId: { in: [...ids] } },
			select: {
				gmailMessageId: true,
				thread: { select: { companyId: true, contactId: true } },
			},
		});
		const seen = new Set(
			alreadyHave
				.filter(
					(existing) =>
						!repairUnlinked ||
						existing.thread.companyId !== null ||
						existing.thread.contactId !== null,
				)
				.map((existing) => existing.gmailMessageId)
				.filter((id): id is string => id !== null),
		);
		for (const id of skip) seen.add(id);
		const finished = new Set(seen);

		const pending = ids.filter((id) => !seen.has(id));
		const batch = pending.slice(0, MAX_MESSAGES_PER_TICK);
		let remaining = pending.length - batch.length;

		if (batch.length === 0) return { written: 0, remaining, finished };

		const context = await this.threads.context(deadline);

		let written = 0;

		try {
			for (const [index, id] of batch.entries()) {
				if (overdue(deadline)) {
					remaining += batch.length - index;
					break;
				}

				const message = await session.call((accessToken) =>
					this.gmail.getMessage(accessToken, id),
				);
				if (message.outcome === "unauthorized") {
					return { written, remaining, finished, unauthorized: message.reason };
				}
				if (message.outcome === "rate-limited") {
					remaining += batch.length - index;
					break;
				}
				if (message.outcome === "cursor-invalid") {
					finished.add(id);
					continue;
				}
				if (message.outcome === "failed") {
					if (message.retryable) {
						remaining += batch.length - index;
						break;
					}
					finished.add(id);
					continue;
				}

				finished.add(id);
				const parsed = this.parse(message.data);
				if (!parsed) continue;

				const stored = await this.threads.store(
					row,
					{ mailbox, origin: "gmail" },
					parsed,
					context,
				);
				if (stored) written += 1;
			}
		} finally {
			await this.threads.drain(context);
		}

		return { written, remaining, finished };
	}

	async ingestMessages(
		row: MailboxSync,
		mailbox: string,
		messages: readonly GmailMessage[],
	): Promise<number> {
		const context = await this.threads.context(deadlineIn(SYNC_TICK.budgetMs));
		let written = 0;
		try {
			for (const message of messages) {
				const parsed = this.parse(message);
				if (!parsed) continue;
				const stored = await this.threads.store(
					row,
					{ mailbox, origin: "gmail" },
					parsed,
					context,
				);
				if (stored) written += 1;
			}
		} finally {
			await this.threads.drain(context);
		}
		return written;
	}

	private parse(message: GmailMessage): IncomingMessage | null {
		if (message.labelIds?.includes("DRAFT")) return null;

		const headers = message.payload?.headers;

		const rawMessageId = header(headers, "message-id");
		if (!rawMessageId) return null;

		const from = parseAddress(header(headers, "from") ?? "");
		if (!from) return null;

		const sentAt = this.sentAt(message, headers);
		if (!sentAt) return null;

		const rootId = rootMessageId(headers) ?? normaliseMessageId(rawMessageId);

		const to = parseAddressList(header(headers, "to")).map((person) => ({
			email: person.email,
			name: person.name,
			kind: "to" as const,
		}));

		const cc = parseAddressList(header(headers, "cc")).map((person) => ({
			email: person.email,
			name: person.name,
			kind: "cc" as const,
		}));

		const transcript = plainTextBody(message.payload);

		return {
			rfcMessageId: normaliseMessageId(rawMessageId),
			rootId,
			subject: header(headers, "subject"),
			from,
			recipients: [...to, ...cc],
			body: stripQuotedHistory(transcript),
			transcript,
			sentAt,
			gmailMessageId: message.id ?? null,
		};
	}

	private sentAt(
		message: GmailMessage,
		headers: readonly GmailHeader[] | undefined,
	): Date | null {
		if (message.internalDate) {
			const at = new Date(Number(message.internalDate));
			if (!Number.isNaN(at.getTime())) return at;
		}

		const raw = header(headers, "date");
		if (!raw) return null;

		const at = new Date(raw);
		return Number.isNaN(at.getTime()) ? null : at;
	}

	private async handleFailure(
		row: MailboxSync,
		result: { outcome: string; reason: string; retryAfterMs?: number },
	): Promise<GmailSyncOutcome> {
		if (result.outcome === "unauthorized") {
			await this.state.markNeedsReconnect(row.id, result.reason);
			return {
				source: "gmail",
				userId: row.userId,
				status: "reconnect",
				reason: result.reason,
			};
		}

		if (result.outcome === "rate-limited") {
			await this.state.markRateLimited(row.id, result.retryAfterMs ?? 60_000);
			return {
				source: "gmail",
				userId: row.userId,
				status: "rate-limited",
				reason: result.reason,
			};
		}

		await this.state.markFailed(row.id, result.reason);
		return {
			source: "gmail",
			userId: row.userId,
			status: "failed",
			reason: result.reason,
		};
	}
}
