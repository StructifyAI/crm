import InstantlyLogo from "@crm/ui/components/brand-logos/instantly";
import type { Metadata } from "next";
import { Suspense } from "react";
import { requireSession } from "@/lib/session";
import { getServerQueryClient, getServerTrpc } from "@/lib/trpc/server";
import { InstantlyConnection } from "./instantly-connection";

export const metadata: Metadata = { title: "Instantly" };

export default function InstantlyPage(
	_props: PageProps<"/[slug]/settings/connections/instantly">,
) {
	return (
		<Suspense fallback={null}>
			<InstantlyPageContent />
		</Suspense>
	);
}

async function InstantlyPageContent() {
	await requireSession();
	const queryClient = getServerQueryClient();
	const trpc = getServerTrpc();
	const status = await queryClient.fetchQuery(
		trpc.instantly.status.queryOptions(),
	);

	const [mailboxes, members] = await Promise.all([
		queryClient.fetchQuery(trpc.instantly.listMailboxes.queryOptions()),
		queryClient.fetchQuery(
			trpc.workspace.members.queryOptions({
				q: "",
				sort: "",
				dir: "asc",
				page: 1,
				pageSize: 100,
				role: [],
			}),
		),
	]);

	return (
		<main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-(--spacing-page-inline) pt-(--spacing-page-top) pb-(--spacing-page-bottom)">
			<div className="mx-auto flex w-full max-w-(--container-page) flex-col divide-y">
				<header className="flex items-center gap-3 px-(--spacing-block-inline) pb-5">
					<InstantlyLogo className="size-6" />
					<h1 className="font-medium text-xl">Instantly</h1>
				</header>
				<InstantlyConnection
					status={status}
					members={members.rows.map((member) => ({
						id: member.userId,
						name: member.name,
						email: member.email,
					}))}
					mailboxes={mailboxes}
				/>
			</div>
		</main>
	);
}
