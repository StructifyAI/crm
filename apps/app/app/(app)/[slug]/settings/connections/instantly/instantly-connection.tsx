"use client";

import { Button } from "@crm/ui/components/button";
import { Icon } from "@crm/ui/components/icon";
import { Input } from "@crm/ui/components/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@crm/ui/components/select";
import { useMutation } from "@tanstack/react-query";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { LocalRelativeTime } from "@/components/local-date-time";
import { useTRPC } from "@/lib/trpc/client";

type Status = {
	lastSyncAt: string | null;
	leads: number;
};

type Mailbox = {
	id: string;
	emailAccount: string;
	ownerId: string | null;
	ownerName: string | null;
	ownerEmail: string | null;
	lastSeenAt: string | null;
};

type Member = { id: string; name: string; email: string };

export function InstantlyConnection({
	status,
	members,
	mailboxes: initialMailboxes,
}: {
	status: Status;
	members: Member[];
	mailboxes: Mailbox[];
}) {
	const trpc = useTRPC();
	const [mailboxes, setMailboxes] = useState(initialMailboxes);
	const [emailAccount, setEmailAccount] = useState("");
	const addMailbox = useMutation(
		trpc.instantly.addMailbox.mutationOptions({
			onSuccess: (mailbox) => {
				setMailboxes((rows) =>
					[...rows.filter((row) => row.id !== mailbox.id), mailbox].sort(
						(a, b) => a.emailAccount.localeCompare(b.emailAccount),
					),
				);
				setEmailAccount("");
				toast.success("Mailbox added.");
			},
			onError: (error) => toast.error(error.message),
		}),
	);
	const setOwner = useMutation(
		trpc.instantly.setMailboxOwner.mutationOptions({
			onSuccess: (mailbox) => {
				setMailboxes((rows) =>
					rows.map((row) => (row.id === mailbox.id ? mailbox : row)),
				);
				toast.success("Mailbox owner updated.");
			},
			onError: (error) => toast.error(error.message),
		}),
	);
	const removeMailbox = useMutation(
		trpc.instantly.removeMailbox.mutationOptions({
			onSuccess: (_, input) => {
				setMailboxes((rows) => rows.filter((row) => row.id !== input.id));
				toast.success("Mailbox removed.");
			},
			onError: (error) => toast.error(error.message),
		}),
	);
	const mappedMailboxes = mailboxes.filter((mailbox) => mailbox.ownerId).length;

	return (
		<>
			<section className="flex flex-col gap-4 px-(--spacing-block-inline) py-5">
				<div>
					<h2 className="font-medium text-sm">Lead sync</h2>
					<p className="mt-1 text-muted-foreground text-xs">
						The Structify instantly-crm pipeline sends campaign leads, sent
						emails and replies to this CRM.
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-3">
					<p className="text-sm">
						{status.lastSyncAt ? (
							<>
								Last synced <LocalRelativeTime date={status.lastSyncAt} />
							</>
						) : (
							"Not synced yet"
						)}
					</p>
					<p className="text-muted-foreground text-sm">{status.leads} leads</p>
				</div>
			</section>
			<section className="flex flex-col gap-4 px-(--spacing-block-inline) py-5">
				<div>
					<h2 className="font-medium text-sm">Who owns new contacts</h2>
					<p className="mt-1 text-muted-foreground text-xs">
						A contact created from a reply is owned by whoever owns the mailbox
						it replied to. Unmapped mailboxes create unowned contacts.
					</p>
				</div>
				<div className="flex items-center justify-between gap-4">
					<p className="text-sm">
						{mappedMailboxes} of {mailboxes.length} mapped
					</p>
					<form
						className="flex items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							addMailbox.mutate({ emailAccount });
						}}
					>
						<Input
							type="email"
							value={emailAccount}
							onChange={(event) => setEmailAccount(event.target.value)}
							placeholder="email account"
							aria-label="Email account"
						/>
						<Button
							type="submit"
							size="sm"
							disabled={!emailAccount || addMailbox.isPending}
						>
							<Icon icon={PlusIcon} />
							Add mailbox
						</Button>
					</form>
				</div>
				<div className="overflow-hidden rounded-lg border">
					{mailboxes.length === 0 ? (
						<p className="px-4 py-4 text-muted-foreground text-sm">
							Mailboxes appear here on their own after their first synced lead.
						</p>
					) : (
						<div className="divide-y">
							{mailboxes.map((mailbox) => (
								<div
									className="flex items-center gap-4 px-4 py-3"
									key={mailbox.id}
								>
									<div className="min-w-0 flex-1">
										<p className="truncate font-medium text-sm">
											{mailbox.emailAccount}
										</p>
										<p className="text-muted-foreground text-xs">
											{mailbox.lastSeenAt
												? `Last seen ${new Date(mailbox.lastSeenAt).toLocaleString()}`
												: "Added manually"}
										</p>
									</div>
									<Select
										value={mailbox.ownerId ?? "unassigned"}
										onValueChange={(ownerId) =>
											setOwner.mutate({
												id: mailbox.id,
												ownerId: ownerId === "unassigned" ? null : ownerId,
											})
										}
									>
										<SelectTrigger
											className="w-48"
											aria-label={`Owner for ${mailbox.emailAccount}`}
										>
											<SelectValue placeholder="Unassigned" />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="unassigned">Unassigned</SelectItem>
											{members.map((member) => (
												<SelectItem value={member.id} key={member.id}>
													{member.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									<Button
										variant="ghost"
										size="icon"
										aria-label={`Remove ${mailbox.emailAccount}`}
										onClick={() => removeMailbox.mutate({ id: mailbox.id })}
									>
										<Icon icon={Trash2Icon} />
									</Button>
								</div>
							))}
						</div>
					)}
				</div>
			</section>
		</>
	);
}
