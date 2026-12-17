"use client";

import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { CompanyDetail } from "@/lib/types";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { manualPasscodeError, PasscodeChoiceField, type Mode } from "./PasscodeChoiceField";
import { PasscodeReveal } from "./PasscodeReveal";

export function ResetPasscodeModal({
  company,
  open,
  onClose,
  onReset,
}: {
  company: CompanyDetail;
  open: boolean;
  onClose: () => void;
  onReset: (c: CompanyDetail) => void;
}) {
  const [mode, setMode] = useState<Mode>("auto");
  const [passcode, setPasscode] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const submit = async () => {
    setSubmitted(true);
    if (mode === "manual" && manualPasscodeError(passcode)) return;
    setSaving(true);
    setError(null);
    try {
      const body = mode === "auto" ? { passcodeMode: "auto" } : { passcodeMode: "manual", passcode };
      const r = await api<{ company: CompanyDetail; passcode: string }>(`/admin/companies/${company.id}/reset-passcode`, { body });
      setResult(r.passcode);
      onReset(r.company);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "Something went wrong.";
      if (err instanceof ApiError && (err.status === 409 || err.status === 400)) setServerError(msg);
      else setError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      locked={saving}
      title={result ? "Passcode reset" : `Reset passcode for ${company.name}?`}
      size="md"
      footer={
        result ? (
          <Button variant="primary" onClick={onClose} autoFocus>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submit} loading={saving}>
              Reset passcode
            </Button>
          </>
        )
      }
    >
      {result ? (
        <PasscodeReveal heading="New passcode ready" companyName={company.name} passcode={result} contactPhone={company.contactPhone} />
      ) : (
        <div className="flex flex-col gap-5">
          {error && <Alert tone="bad">{error}</Alert>}
          <Alert tone="warn">
            The current passcode stops working immediately and {company.name} is signed out on every device. Share the
            new passcode with them after resetting.
          </Alert>
          <PasscodeChoiceField
            mode={mode}
            onModeChange={(m) => {
              setMode(m);
              setServerError(null);
            }}
            passcode={passcode}
            onPasscodeChange={(v) => {
              setPasscode(v);
              setServerError(null);
            }}
            serverError={serverError}
            showErrors={submitted}
          />
        </div>
      )}
    </Modal>
  );
}
