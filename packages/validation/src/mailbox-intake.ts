import { z } from "zod";
import { granolaNote } from "./granola";

export type GmailPartInput = {
	mimeType?: string;
	filename?: string;
	headers?: { name: string; value: string }[];
	body?: { data?: string; size?: number; attachmentId?: string };
	parts?: GmailPartInput[];
};

const gmailPart: z.ZodType<GmailPartInput> = z.lazy(() =>
	z.object({
		mimeType: z.string().optional(),
		filename: z.string().optional(),
		headers: z
			.array(z.object({ name: z.string(), value: z.string() }))
			.optional(),
		body: z
			.object({
				data: z.string().optional(),
				size: z.number().optional(),
				attachmentId: z.string().optional(),
			})
			.optional(),
		parts: z.array(gmailPart).optional(),
	}),
);

export const gmailMessage = z.object({
	id: z.string(),
	threadId: z.string().optional(),
	labelIds: z.array(z.string()).optional(),
	snippet: z.string().optional(),
	internalDate: z.string().optional(),
	historyId: z.string().optional(),
	payload: z
		.custom<GmailPartInput>((value) => gmailPart.safeParse(value).success)
		.meta({ type: "object" })
		.optional(),
});

const googleEventTime = z.object({
	dateTime: z.string().optional(),
	date: z.string().optional(),
	timeZone: z.string().optional(),
});

const googlePerson = z.object({
	email: z.string().optional(),
	displayName: z.string().optional(),
	self: z.boolean().optional(),
});

export const googleEvent = z.object({
	id: z.string().optional(),
	iCalUID: z.string().optional(),
	status: z.string().optional(),
	summary: z.string().optional(),
	description: z.string().optional(),
	location: z.string().optional(),
	hangoutLink: z.string().optional(),
	htmlLink: z.string().optional(),
	recurringEventId: z.string().optional(),
	start: googleEventTime.optional(),
	end: googleEventTime.optional(),
	originalStartTime: googleEventTime.optional(),
	organizer: googlePerson.optional(),
	creator: googlePerson.optional(),
	attendees: z
		.array(
			z.object({
				email: z.string().optional(),
				displayName: z.string().optional(),
				responseStatus: z.string().optional(),
				organizer: z.boolean().optional(),
				self: z.boolean().optional(),
				resource: z.boolean().optional(),
			}),
		)
		.optional(),
	conferenceData: z
		.object({
			entryPoints: z
				.array(
					z.object({
						entryPointType: z.string().optional(),
						uri: z.string().optional(),
					}),
				)
				.optional(),
		})
		.optional(),
});

const mailbox = z.string().trim().toLowerCase().email();

export const gmailIntakeInput = z.object({
	mailbox,
	messages: z.array(gmailMessage).max(200),
});

export const calendarIntakeInput = z.object({
	mailbox,
	events: z.array(googleEvent).max(500),
});

export const granolaIntakeInput = z.object({
	notes: z.array(granolaNote).max(100),
});

export const intakeOutput = z.object({
	received: z.number().int(),
	written: z.number().int(),
});

export type GmailIntakeInput = z.infer<typeof gmailIntakeInput>;
export type CalendarIntakeInput = z.infer<typeof calendarIntakeInput>;
export type GranolaIntakeInput = z.infer<typeof granolaIntakeInput>;
export type IntakeOutput = z.infer<typeof intakeOutput>;
