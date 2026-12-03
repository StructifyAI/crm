import {
	AUTO_DEAL_FIELD,
	NON_PRIMARY_DEAL_CONTACT_ROLE,
} from "./auto-deal-config";
import { OPEN_DEAL_STAGES } from "./deal-stage";
import { Prisma } from "./generated/prisma/client";

export const eligibleDealContact = {
	contact: { archivedAt: null },
	OR: [{ role: null }, { role: { not: NON_PRIMARY_DEAL_CONTACT_ROLE } }],
} satisfies Prisma.DealContactWhereInput;

export async function lockAutoDeals(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	dealIds: string[],
) {
	if (dealIds.length === 0) return;
	await tx.$queryRaw`SELECT id FROM deal WHERE id IN (${Prisma.join(dealIds)}) ORDER BY id FOR NO KEY UPDATE`;
}

export async function disableAutoWithoutContacts(
	tx: Prisma.TransactionClient,
	dealIds: string[],
) {
	if (dealIds.length === 0) return;
	await tx.fieldValue.updateMany({
		where: {
			bool: true,
			field: {
				entity: "DEAL",
				key: AUTO_DEAL_FIELD,
				type: "CHECKBOX",
				archivedAt: null,
			},
			deal: {
				id: { in: dealIds },
				archivedAt: null,
				stage: { in: [...OPEN_DEAL_STAGES] },
				contacts: { none: eligibleDealContact },
			},
		},
		data: { bool: false },
	});
}
