"use client";

import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { CompanyDetail } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Modal } from "@/components/ui/Modal";
import { CompanyFormFields, emptyForm, formToBody, validateCompanyForm, type CompanyForm, type FormErrors } from "./CompanyFormFields";
import { manualPasscodeError, PasscodeChoiceField, type Mode } from "./PasscodeChoiceField";
import { PasscodeReveal } from "./PasscodeReveal";

export function NewCompanyModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [form, setForm] = useState<CompanyForm>(emptyForm);
  const [mode, setMode] = useState<Mode>("auto");
  const [passcode, setPasscode] = useState("");
  const [errors, setErrors] = useState<FormErrors>({});
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ company: CompanyDetail; passcode: string } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const dirty = !result && (Object.values(form).some((v) => v.trim()) || passcode.length > 0);

  const reset = () => {
    setForm(emptyForm);
    setMode("auto");
    setPasscode("");
    setErrors({});
    setPasscodeError(null);
    setFormError(null);
    setSubmitted(false);
    setResult(null);
  };

  const close = () => {
    if (saving) return;
    if (dirty) return setConfirmDiscard(true);
    const created = result?.company.id;
    reset();
    onClose();
    if (created) onCreated(created);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    const fe = validateCompanyForm(form);
    const pe = mode === "manual" ? manualPasscodeError(passcode) : null;
    setErrors({});
    setPasscodeError(null);
    setFormError(null);
    if (Object.keys(fe).length || pe) return;
    setSaving(true);
    try {
      const body = { ...formToBody(form), ...(mode === "auto" ? { passcodeMode: "auto" } : { passcodeMode: "manual", passcode }) };
      setResult(await api<{ company: CompanyDetail; passcode: string }>("/admin/companies", { body }));
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "Something went wrong.";
      if (err instanceof ApiError && err.status === 409) setPasscodeError(msg);
      else if (err instanceof ApiError && err.field && err.field in emptyForm) setErrors({ [err.field]: msg });
      else setFormError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={close}
        locked={saving}
        title={result ? "Company created" : "New company"}
        description={result ? undefined : "The company signs in with a 6-digit passcode. No email or password needed."}
        footer={
          result ? (
            <Button variant="primary" onClick={close} autoFocus>
              Done
            </Button>
          ) : (
            <>
              <Button onClick={close} disabled={saving}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" form="new-company-form" loading={saving}>
                Create company
              </Button>
            </>
          )
        }
      >
        {result ? (
          <PasscodeReveal
            heading="Company created"
            companyName={result.company.name}
            passcode={result.passcode}
            contactPhone={result.company.contactPhone}
          />
        ) : (
          <form id="new-company-form" onSubmit={submit} noValidate className="flex flex-col gap-5">
            {formError && <Alert tone="bad">{formError}</Alert>}
            <CompanyFormFields form={form} onChange={(f) => {
                setForm(f);
                setErrors({});
              }}
              errors={{ ...(submitted ? validateCompanyForm(form) : {}), ...errors }} autoFocus />
            <PasscodeChoiceField
              mode={mode}
              onModeChange={(m) => {
                setMode(m);
                setPasscodeError(null);
              }}
              passcode={passcode}
              onPasscodeChange={(v) => {
                setPasscode(v);
                setPasscodeError(null);
              }}
              serverError={passcodeError}
              showErrors={submitted}
            />
          </form>
        )}
      </Modal>
      <ConfirmDialog
        open={confirmDiscard}
        title="Discard this company?"
        confirmLabel="Discard"
        danger
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          reset();
          onClose();
        }}
      >
        You have unsaved details. They&apos;ll be lost if you close this form.
      </ConfirmDialog>
    </>
  );
}
