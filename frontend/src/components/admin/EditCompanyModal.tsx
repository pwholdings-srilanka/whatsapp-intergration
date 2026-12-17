"use client";

import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { CompanyDetail } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { CompanyFormFields, formToBody, validateCompanyForm, type CompanyForm } from "./CompanyFormFields";

const toForm = (c: CompanyDetail): CompanyForm => ({
  name: c.name,
  contactName: c.contactName ?? "",
  contactPhone: c.contactPhone ?? "",
  notes: c.notes ?? "",
});

export function EditCompanyModal({
  company,
  open,
  onClose,
  onSaved,
}: {
  company: CompanyDetail;
  open: boolean;
  onClose: () => void;
  onSaved: (c: CompanyDetail) => void;
}) {
  const [form, setForm] = useState(() => toForm(company));
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const errors = submitted ? validateCompanyForm(form) : {};

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (Object.keys(validateCompanyForm(form)).length) return;
    setSaving(true);
    setError(null);
    try {
      const { company: saved } = await api<{ company: CompanyDetail }>(`/admin/companies/${company.id}`, {
        method: "PATCH",
        body: formToBody(form),
      });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      locked={saving}
      title="Edit company"
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="edit-company-form" loading={saving}>
            Save changes
          </Button>
        </>
      }
    >
      <form id="edit-company-form" onSubmit={submit} noValidate className="flex flex-col gap-4">
        {error && <Alert tone="bad">{error}</Alert>}
        <CompanyFormFields form={form} onChange={setForm} errors={errors} autoFocus />
      </form>
    </Modal>
  );
}
