import { ContactDirection, type Db } from "@crm/db";
import { AUTOMATIC_OUTBOUND, REPLY_DEAL } from "./automatic-outbound-config";

export async function replyDealFields(
	db: Pick<Db, "fieldDefinition">,
	auto: boolean | null,
): Promise<Record<string, string | boolean>> {
	const fields = await db.fieldDefinition.findMany({
		where: {
			entity: "DEAL",
			archivedAt: null,
			OR: [
				{
					key: REPLY_DEAL.motionField,
					type: "SELECT",
					options: {
						some: {
							label: { equals: REPLY_DEAL.motion, mode: "insensitive" },
							archivedAt: null,
						},
					},
				},
				...(auto !== null
					? [{ key: AUTOMATIC_OUTBOUND.dealField, type: "CHECKBOX" as const }]
					: []),
			],
		},
		select: { key: true },
	});
	return Object.fromEntries(
		fields.map(({ key }) => [
			key,
			key === REPLY_DEAL.motionField ? REPLY_DEAL.motion : (auto ?? false),
		]),
	);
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
