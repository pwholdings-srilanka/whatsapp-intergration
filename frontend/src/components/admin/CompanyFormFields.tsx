"use client";

import { Field, Input, Textarea } from "@/components/ui/Field";

export interface CompanyForm {
  name: string;
  contactName: string;
  contactPhone: string;
  notes: string;
}
export const emptyForm: CompanyForm = { name: "", contactName: "", contactPhone: "", notes: "" };

export type FormErrors = Partial<Record<keyof CompanyForm, string>>;

export function validateCompanyForm(f: CompanyForm): FormErrors {
  const e: FormErrors = {};
  if (!f.name.trim()) e.name = "Company name is required.";
  else if (f.name.trim().length > 200) e.name = "Keep the name under 200 characters.";
  const phone = f.contactPhone.replace(/[\s()-]/g, "");
  if (phone && !/^\+?\d{7,15}$/.test(phone)) e.contactPhone = "Enter a valid phone number, e.g. +94 77 123 4567.";
  if (f.notes.length > 2000) e.notes = "Keep notes under 2000 characters.";
  return e;
}

export function CompanyFormFields({
  form,
  onChange,
  errors,
  autoFocus,
}: {
  form: CompanyForm;
  onChange: (f: CompanyForm) => void;
  errors: FormErrors;
  autoFocus?: boolean;
}) {
  const set = (k: keyof CompanyForm) => (e: { target: { value: string } }) => onChange({ ...form, [k]: e.target.value });
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Company name" required error={errors.name} className="sm:col-span-2">
        {(a) => (
          <Input
            id={a.id}
            aria-describedby={a.describedBy}
            invalid={a.invalid}
            value={form.name}
            onChange={set("name")}
            autoFocus={autoFocus}
            maxLength={200}
            autoComplete="organization"
          />
        )}
      </Field>
      <Field label="Contact name" error={errors.contactName}>
        {(a) => (
          <Input id={a.id} aria-describedby={a.describedBy} invalid={a.invalid} value={form.contactName} onChange={set("contactName")} maxLength={200} autoComplete="name" />
        )}
      </Field>
      <Field label="Contact phone" hint="WhatsApp number with country code, e.g. +94 77 123 4567" error={errors.contactPhone}>
        {(a) => (
          <Input
            id={a.id}
            aria-describedby={a.describedBy}
            invalid={a.invalid}
            value={form.contactPhone}
            onChange={set("contactPhone")}
            inputMode="tel"
            placeholder="+94 77 123 4567"
            autoComplete="tel"
          />
        )}
      </Field>
      <Field label="Notes" error={errors.notes} className="sm:col-span-2">
        {(a) => (
          <Textarea id={a.id} aria-describedby={a.describedBy} invalid={a.invalid} value={form.notes} onChange={set("notes")} maxLength={2000} rows={3} />
        )}
      </Field>
    </div>
  );
}

export const formToBody = (f: CompanyForm) => ({
  name: f.name.trim(),
  contactName: f.contactName.trim(),
  contactPhone: f.contactPhone.trim(),
  notes: f.notes.trim(),
});
