"use client";

import { Field, FieldError, FieldLabel } from "@crm/ui/components/field";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@crm/ui/components/select";
import { useQuery } from "@tanstack/react-query";
import type { FieldEntity } from "@/components/crm/fields/fields-entity";
import { useTRPC } from "@/lib/trpc/client";

export type RequiredFieldValues = Record<string, string>;

export function requiredFieldInputId(key: string) {
	return `required-field-${key}`;
}

export function useRequiredFields(entity: FieldEntity) {
	const trpc = useTRPC();
	const query = useQuery(
		trpc.fields.list.queryOptions({ entity, includeArchived: false }),
	);

	const fields = (query.data ?? []).filter(
		(field) => field.required && field.type === "SELECT",
	);

	const missing = (values: RequiredFieldValues) =>
		fields.filter((field) => !values[field.key]);

	return { fields, missing };
}

export function RequiredFieldSelects({
	fields,
	values,
	errors,
	onChange,
}: {
	fields: ReturnType<typeof useRequiredFields>["fields"];
	values: RequiredFieldValues;
	errors?: Record<string, string>;
	onChange: (key: string, value: string) => void;
}) {
	return fields.map((field) => {
		const id = requiredFieldInputId(field.key);
		const error = errors?.[id];

		return (
			<Field key={field.id} data-invalid={!!error}>
				<FieldLabel htmlFor={id}>{field.label}</FieldLabel>
				<Select
					value={values[field.key] ?? ""}
					onValueChange={(value) => onChange(field.key, value)}
				>
					<SelectTrigger
						id={id}
						aria-invalid={!!error}
						aria-describedby={error ? `${id}-error` : undefined}
					>
						<SelectValue placeholder={`Choose ${field.label.toLowerCase()}`} />
					</SelectTrigger>
					<SelectContent>
						{field.options.map((option) => (
							<SelectItem key={option.id} value={option.id}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<FieldError id={`${id}-error`}>{error}</FieldError>
			</Field>
		);
	});
}
