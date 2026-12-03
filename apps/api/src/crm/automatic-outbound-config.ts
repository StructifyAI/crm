import { AUTO_DEAL_FIELD } from "@crm/db/fields";

export const AUTOMATIC_OUTBOUND = {
	dealField: AUTO_DEAL_FIELD,
	touchSources: [
		"extrovert",
		"linkedin-drain",
		"connect-drain",
		"comment-drain",
	],
	emailSource: "instantly",
} as const;

export const REPLY_DEAL = {
	motionField: "motion",
	motion: "Direct",
} as const;
