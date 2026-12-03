import {
	calendarIntakeInput,
	gmailIntakeInput,
	granolaIntakeInput,
	intakeOutput,
} from "@crm/validation/mailbox-intake";
import { Inject } from "@nestjs/common";
import { Input, Mutation, Router, UseMiddlewares } from "nestjs-trpc";
import type { z } from "zod";
import { AuthMiddleware } from "../trpc/middlewares/auth.middleware";
import { restMeta } from "../trpc/openapi";
import { IntakeService } from "./intake.service";

@Router({ alias: "intake" })
@UseMiddlewares(AuthMiddleware)
export class IntakeRouter {
	constructor(@Inject(IntakeService) private readonly intake: IntakeService) {}

	@Mutation({
		input: gmailIntakeInput,
		output: intakeOutput,
		meta: restMeta("POST", "/intake/gmail", ["Intake"]),
	})
	async gmail(@Input() input: z.infer<typeof gmailIntakeInput>) {
		return this.intake.gmailMessages(input);
	}

	@Mutation({
		input: calendarIntakeInput,
		output: intakeOutput,
		meta: restMeta("POST", "/intake/calendar", ["Intake"]),
	})
	async calendar(@Input() input: z.infer<typeof calendarIntakeInput>) {
		return this.intake.calendarEvents(input);
	}

	@Mutation({
		input: granolaIntakeInput,
		output: intakeOutput,
		meta: restMeta("POST", "/intake/granola", ["Intake"]),
	})
	async granola(@Input() input: z.infer<typeof granolaIntakeInput>) {
		return this.intake.granolaNotes(input);
	}
}
