import type { Db } from "@crm/db";
import type {
	CalendarIntakeInput,
	GmailIntakeInput,
	GranolaIntakeInput,
	IntakeOutput,
} from "@crm/validation/mailbox-intake";
import { Injectable, NotFoundException } from "@nestjs/common";
import { InjectDatabase } from "../database/database.constants";
import { CalendarSyncService } from "../google/calendar-sync.service";
import { GmailSyncService } from "../google/gmail-sync.service";
import { GranolaSyncService } from "../granola/granola-sync.service";
import type { GoogleSyncSource } from "../mailbox/mailbox.constants";

@Injectable()
export class IntakeService {
	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly gmail: GmailSyncService,
		private readonly calendar: CalendarSyncService,
		private readonly granola: GranolaSyncService,
	) {}

	async gmailMessages(input: GmailIntakeInput): Promise<IntakeOutput> {
		const row = await this.mailboxRow(input.mailbox, "gmail");
		const written = await this.gmail.ingestMessages(
			row,
			input.mailbox,
			input.messages,
		);
		return { received: input.messages.length, written };
	}

	async calendarEvents(input: CalendarIntakeInput): Promise<IntakeOutput> {
		const row = await this.mailboxRow(input.mailbox, "calendar");
		const written = await this.calendar.ingestEvents(row, input.events);
		return { received: input.events.length, written };
	}

	async granolaNotes(input: GranolaIntakeInput): Promise<IntakeOutput> {
		const written = await this.granola.ingestNotes(input.notes);
		return { received: input.notes.length, written };
	}

	private async mailboxRow(mailbox: string, source: GoogleSyncSource) {
		const row = await this.db.mailboxSync.findFirst({
			where: {
				source,
				user: { email: { equals: mailbox, mode: "insensitive" } },
			},
		});
		if (!row) {
			throw new NotFoundException(`${mailbox} has no ${source} connection.`);
		}
		return row;
	}
}
