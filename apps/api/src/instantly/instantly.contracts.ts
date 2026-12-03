import {
	instantlyCampaign,
	instantlyLead,
} from "@crm/validation/instantly-api";
import { z } from "zod";
import { INSTANTLY } from "./instantly-config";

export const instantlyStatusOutput = z.object({
	connected: z.boolean(),
	webhookPath: z.string().nullable(),
	lastEventAt: z.string().nullable(),
	canManage: z.boolean(),
	mailboxes: z.object({
		total: z.number(),
		mapped: z.number(),
	}),
	apiKeyConfigured: z.boolean(),
	lastSyncAt: z.string().nullable(),
	syncError: z.string().nullable(),
	leads: z.number(),
	emailsSyncedThrough: z.string().nullable(),
	repliesSyncedThrough: z.string().nullable(),
});

export const instantlyApiKeyInput = z.object({
	apiKey: z.string().trim().min(1),
});

export const instantlySyncOutput = z.object({
	emails: z.number(),
	replies: z.number(),
	error: z.string().nullable(),
});

export const instantlyCampaignLeadsInput = z.object({
	campaign: instantlyCampaign,
	leads: z.array(instantlyLead).max(INSTANTLY.sync.leadsPerRequest),
});

export const instantlyCampaignLeadsOutput = z.object({
	leads: z.number(),
	matched: z.number(),
});

export const instantlyPruneLeadsInput = z.object({
	before: z.iso.datetime(),
});

export const instantlyPruneLeadsOutput = z.object({
	removed: z.number(),
});

export const instantlyMailboxOutput = z.object({
	id: z.string(),
	emailAccount: z.string(),
	ownerId: z.string().nullable(),
	ownerName: z.string().nullable(),
	ownerEmail: z.string().nullable(),
	lastSeenAt: z.string().nullable(),
});

export const instantlyMailboxesOutput = z.array(instantlyMailboxOutput);

export const instantlyAddMailboxInput = z.object({
	emailAccount: z.email().transform((email) => email.toLowerCase()),
});

export const instantlySetMailboxOwnerInput = z.object({
	id: z.string().min(1),
	ownerId: z.string().nullable(),
});

export const instantlyRemoveMailboxInput = z.object({
	id: z.string().min(1),
});

export type InstantlyStatus = z.infer<typeof instantlyStatusOutput>;
export type InstantlyCampaignLeadsInput = z.infer<
	typeof instantlyCampaignLeadsInput
>;
export type InstantlyMailbox = z.infer<typeof instantlyMailboxOutput>;
export type InstantlyAddMailboxInput = z.infer<typeof instantlyAddMailboxInput>;
export type InstantlySetMailboxOwnerInput = z.infer<
	typeof instantlySetMailboxOwnerInput
>;
