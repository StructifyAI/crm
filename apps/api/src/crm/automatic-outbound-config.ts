export const AUTOMATIC_OUTBOUND = {
	dealField: "auto",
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
