import { ContactDirection, type Db } from "@crm/db";
import { AUTOMATIC_OUTBOUND } from "./automatic-outbound-config";

export async function automaticDealFields(
	db: Db,
): Promise<Record<string, boolean>> {
	const field = await db.fieldDefinition.findFirst({
		where: {
			entity: "DEAL",
			key: AUTOMATIC_OUTBOUND.dealField,
			type: "CHECKBOX",
			archivedAt: null,
		},
		select: { key: true },
	});
	return field ? { [field.key]: true } : {};
}

export async function receivedAutomaticOutbound(
	db: Db,
	contactId: string,
): Promise<boolean> {
	const touch = await db.activity.findFirst({
		where: {
			contactId,
			OR: [
				...AUTOMATIC_OUTBOUND.touchSources.map((source) => ({
					meta: { path: ["source"], equals: source },
				})),
				{
					direction: ContactDirection.OUT,
					meta: { path: ["source"], equals: AUTOMATIC_OUTBOUND.emailSource },
				},
			],
		},
		select: { id: true },
	});
	if (touch) return true;
	const prospect = await db.extrovertProspect.findFirst({
		where: {
			contactId,
			campaignId: { not: null },
			OR: [
				{ directComments: { gt: 0 } },
				{ indirectComments: { gt: 0 } },
				{ likes: { gt: 0 } },
				{ connectedDate: { not: null } },
				{ connectionStatus: { in: ["connected", "pending"] } },
			],
		},
		select: { id: true },
	});
	return prospect !== null;
}
