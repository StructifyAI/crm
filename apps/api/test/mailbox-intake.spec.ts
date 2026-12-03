import { describe, expect, it } from "bun:test";
import {
	calendarIntakeInput,
	gmailIntakeInput,
} from "@crm/validation/mailbox-intake";

describe("mailbox intake input", () => {
	it("parses a raw Gmail message with nested parts", () => {
		const parsed = gmailIntakeInput.parse({
			mailbox: " Alex@Structify.ai ",
			messages: [
				{
					id: "m-1",
					threadId: "t-1",
					internalDate: "1754038800000",
					payload: {
						mimeType: "multipart/alternative",
						headers: [{ name: "From", value: "jane@acme.com" }],
						parts: [{ mimeType: "text/plain", body: { data: "SGVsbG8" } }],
					},
				},
			],
		});

		expect(parsed.mailbox).toBe("alex@structify.ai");
		expect(parsed.messages[0]?.payload?.parts).toHaveLength(1);
	});

	it("rejects a message without a Gmail id", () => {
		const result = gmailIntakeInput.safeParse({
			mailbox: "alex@structify.ai",
			messages: [{ threadId: "t-1" }],
		});

		expect(result.success).toBe(false);
	});

	it("rejects a calendar payload without a mailbox address", () => {
		const result = calendarIntakeInput.safeParse({
			mailbox: "alex",
			events: [],
		});

		expect(result.success).toBe(false);
	});
});
