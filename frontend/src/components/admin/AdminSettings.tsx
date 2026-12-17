"use client";

import { Eye, EyeOff, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { isWeakPasscode } from "@/lib/passcode";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Field, Input } from "@/components/ui/Field";
import { useToast } from "@/components/ui/Toast";
import { handleAuthError } from "./AdminShell";

type Errors = Partial<Record<"currentPasscode" | "newPasscode" | "confirm", string>>;

export function AdminSettings() {
  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-5 p-4 md:p-6">
      <h1 className="text-page font-semibold text-ink">Settings</h1>
      <div className="grid gap-5 md:grid-cols-[220px_1fr]">
        <nav aria-label="Settings categories" className="h-fit rounded-card border border-border bg-surface p-2 shadow-card">
          <p className="px-3 pt-2 pb-1 text-xs font-semibold tracking-wide text-muted uppercase">Organization</p>
          <a
            href="#security"
            aria-current="page"
            className="flex items-center gap-2 rounded-md border-l-[3px] border-accent bg-accent-soft px-3 py-2 text-sm font-medium text-accent"
          >
            <ShieldCheck className="size-4" strokeWidth={1.8} aria-hidden="true" />
            Security
          </a>
        </nav>
        <div id="security" className="flex flex-col gap-5">
          <ChangePasscodeCard />
          <SignOutOthersCard />
        </div>
      </div>
    </div>
  );
}

function ChangePasscodeCard() {
  const router = useRouter();
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const validate = (): Errors => {
    const e: Errors = {};
    if (!current) e.currentPasscode = "Enter your current passcode.";
    if (!/^\d{8,12}$/.test(next)) e.newPasscode = "Use 8 to 12 digits.";
    else if (isWeakPasscode(next)) e.newPasscode = "Too easy to guess. Avoid repeated or sequential digits.";
    else if (next === current) e.newPasscode = "Must be different from the current passcode.";
    if (confirm !== next) e.confirm = "Passcodes don't match.";
    return e;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = validate();
    setErrors(v);
    setFormError(null);
    if (Object.keys(v).length) return;
    setSaving(true);
    try {
      await api("/admin/change-passcode", { body: { currentPasscode: current, newPasscode: next } });
      setCurrent("");
      setNext("");
      setConfirm("");
      toast.show("Admin passcode changed. Other admin sessions were signed out.");
    } catch (err) {
      if (handleAuthError(err, router)) return;
      if (err instanceof ApiError && err.status === 429) setFormError("Too many wrong attempts. Try again later.");
      else if (err instanceof ApiError && err.field) setErrors({ [err.field]: err.message });
      else setFormError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setSaving(false);
    }
  };

  const digits = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => set(e.target.value.replace(/\D/g, "").slice(0, 12));

  const field = (label: string, key: keyof Errors, value: string, set: (v: string) => void, autoComplete: string, hint?: string) => (
    <Field label={label} required error={errors[key]} hint={hint}>
      {(a) => (
        <Input
          id={a.id}
          aria-describedby={a.describedBy}
          invalid={a.invalid}
          type={show ? "text" : "password"}
          inputMode="numeric"
          autoComplete={autoComplete}
          value={value}
          onChange={digits(set)}
          className="num tracking-widest"
        />
      )}
    </Field>
  );

  return (
    <form onSubmit={submit} noValidate className="rounded-card border border-border bg-surface shadow-card">
      <div className="border-b border-divider px-5 py-4">
        <h2 className="text-section font-semibold text-ink">Change admin passcode</h2>
        <p className="mt-0.5 text-[13px] text-muted">8 to 12 digits. Changing it signs out every other admin session.</p>
      </div>
      <div className="flex max-w-md flex-col gap-4 px-5 py-5">
        {formError && <Alert tone="bad">{formError}</Alert>}
        {field("Current passcode", "currentPasscode", current, setCurrent, "current-password")}
        {field("New passcode", "newPasscode", next, setNext, "new-password", "8-12 digits, no repeated or sequential runs.")}
        {field("Confirm new passcode", "confirm", confirm, setConfirm, "new-password")}
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          className="flex w-fit items-center gap-1.5 text-[13px] font-medium text-accent hover:underline"
          aria-pressed={show}
        >
          {show ? <EyeOff className="size-4" strokeWidth={1.8} /> : <Eye className="size-4" strokeWidth={1.8} />}
          {show ? "Hide passcodes" : "Show passcodes"}
        </button>
      </div>
      <div className={cn("flex justify-end gap-2 border-t border-divider bg-bg/60 px-5 py-3")}>
        <Button variant="primary" type="submit" loading={saving}>
          Change passcode
        </Button>
      </div>
    </form>
  );
}

function SignOutOthersCard() {
  const router = useRouter();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-4 rounded-card border border-border bg-surface p-5 shadow-card">
      <div className="mr-auto">
        <h2 className="text-section font-semibold text-ink">Other admin sessions</h2>
        <p className="mt-0.5 text-[13px] text-muted">Sign out the admin area on every other browser and device. You stay signed in here.</p>
      </div>
      <Button onClick={() => setConfirm(true)}>Sign out all other sessions</Button>
      <ConfirmDialog
        open={confirm}
        title="Sign out all other admin sessions?"
        confirmLabel="Sign out others"
        danger
        loading={saving}
        onCancel={() => setConfirm(false)}
        onConfirm={async () => {
          setSaving(true);
          try {
            await api("/admin/sign-out-others", { body: {} });
            toast.show("Other admin sessions were signed out.");
          } catch (err) {
            if (!handleAuthError(err, router)) toast.show("Couldn't sign out other sessions.", { tone: "error" });
          } finally {
            setSaving(false);
            setConfirm(false);
          }
        }}
      >
        Anyone signed in to the admin area elsewhere will need the admin passcode again.
      </ConfirmDialog>
    </div>
  );
}
