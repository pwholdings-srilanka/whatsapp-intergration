"use client";

import { CheckCircle2, FileText, Image as ImageIcon, Paperclip, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { IconButton } from "@/components/ui/Button";

/**
 * Extra files sent with a message: PDFs or images (JPEG/PNG) from the user's computer, sent after
 * the document's own PDF. Each file is uploaded as soon as it's chosen, in 3 MB parts (hosting in
 * front of the API caps request bodies at ~4.5 MB). Files that aren't sent are removed again.
 */

export const MAX_FILES = 3;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const PART_BYTES = 3 * 1024 * 1024;
const ACCEPT = ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png";

type ServerFile = { id: string; name: string; kind: "pdf" | "jpeg" | "png"; size: number; received: number; ready: boolean };

export interface Attachment {
  key: string;
  name: string;
  size: number;
  kind: "pdf" | "image";
  /** 0-100 while uploading. */
  progress: number;
  state: "uploading" | "ready" | "error";
  id?: string;
  error?: string;
}

const kindOf = (f: File): "pdf" | "image" | null => {
  const n = f.name.toLowerCase();
  if (f.type === "application/pdf" || n.endsWith(".pdf")) return "pdf";
  if (["image/jpeg", "image/png"].includes(f.type) || /\.(jpe?g|png)$/.test(n)) return "image";
  return null;
};

export const formatSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Removes an upload that won't be sent (best effort: unused uploads are deleted after a day anyway). */
function discard(id: string | undefined) {
  if (id) void api(`/app/send-files/${id}`, { method: "DELETE", body: {} }).catch(() => {});
}

/** A slice of the file as base64 (without the data: prefix). */
function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error ?? new Error("read failed"));
    r.readAsDataURL(blob);
  });
}

/** The send window's files. Cleared, and uploads not sent removed, when the window closes. */
export function useAttachments(open: boolean) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Uploads that exist on the server and aren't sent yet (key → file id): removed when the window closes.
  const pending = useRef(new Map<string, string>());
  // Files removed (or the window closed) while their upload was still running.
  const dropped = useRef(new Set<string>());

  // Closing clears the list (adjusting state during render, not in an effect).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setItems([]);
      setError(null);
    }
  }
  useEffect(() => {
    if (open) return;
    for (const [key, id] of pending.current) {
      dropped.current.add(key);
      discard(id);
    }
    pending.current.clear();
  }, [open]);

  const patch = useCallback((key: string, p: Partial<Attachment>) => setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x))), []);

  const upload = async (key: string, file: File) => {
    let id: string | undefined;
    try {
      const start = await api<{ file: ServerFile }>("/app/send-files", { body: { name: file.name, size: file.size } });
      id = start.file.id;
      if (dropped.current.has(key)) return discard(id);
      pending.current.set(key, id);
      patch(key, { id });
      for (let i = 0; i * PART_BYTES < file.size; i++) {
        const data = await base64(file.slice(i * PART_BYTES, (i + 1) * PART_BYTES));
        const r = await api<{ file: ServerFile }>(`/app/send-files/${id}/parts`, { body: { index: i, data } });
        if (dropped.current.has(key)) return discard(id);
        patch(key, { progress: Math.round((r.file.received / r.file.size) * 100), ...(r.file.ready ? { state: "ready" as const, name: r.file.name } : {}) });
      }
    } catch (err) {
      if (dropped.current.has(key)) return discard(id);
      patch(key, { state: "error", error: err instanceof ApiError ? err.message : "Couldn't upload this file. Remove it and try again." });
    }
  };

  const add = (list: FileList | File[]) => {
    setError(null);
    const current = items.filter((x) => x.state !== "error");
    let total = current.reduce((s, x) => s + x.size, 0);
    const next: Attachment[] = [];
    for (const file of Array.from(list)) {
      const kind = kindOf(file);
      if (current.length + next.length >= MAX_FILES) {
        setError(`You can attach up to ${MAX_FILES} files.`);
        break;
      }
      if (!kind) {
        setError(`“${file.name}” isn't a PDF, JPEG or PNG.`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        setError(`“${file.name}” is ${formatSize(file.size)}. Files can be up to 10 MB.`);
        continue;
      }
      if (!file.size) {
        setError(`“${file.name}” is empty.`);
        continue;
      }
      if (total + file.size > MAX_TOTAL_BYTES) {
        setError("The files can be up to 20 MB together.");
        continue;
      }
      total += file.size;
      next.push({ key: `${Date.now()}-${Math.random().toString(36).slice(2)}`, name: file.name, size: file.size, kind, progress: 0, state: "uploading" });
      void upload(next.at(-1)!.key, file);
    }
    if (next.length) setItems((xs) => [...xs, ...next]);
  };

  const remove = (key: string) => {
    dropped.current.add(key);
    discard(pending.current.get(key)); // an upload still running removes its file when its next part comes back
    pending.current.delete(key);
    setItems((xs) => xs.filter((i) => i.key !== key));
    setError(null);
  };

  return {
    items,
    error,
    add,
    remove,
    /** The ids to send (only files fully uploaded). */
    fileIds: items.filter((x) => x.state === "ready" && x.id).map((x) => x.id!),
    uploading: items.some((x) => x.state === "uploading"),
    failed: items.some((x) => x.state === "error"),
    /** Call when the send was queued: its files now belong to that send. */
    markSent: () => pending.current.clear(),
  };
}

export type Attachments = ReturnType<typeof useAttachments>;

/** "Files" in the send window: attach, see progress, remove. */
export function AttachFiles({ att, recipients, noun }: { att: Attachments; recipients: number; noun: string }) {
  const input = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const full = att.items.length >= MAX_FILES;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-ink">
          Files <span className="font-normal text-muted">(optional)</span>
        </span>
        <button
          type="button"
          onClick={() => input.current?.click()}
          disabled={full}
          aria-describedby={hintId}
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border-strong bg-surface px-2.5 text-[13px] font-medium text-text hover:bg-bg disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Paperclip className="size-4" strokeWidth={1.8} aria-hidden="true" />
          Attach file
        </button>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          multiple
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            if (e.target.files?.length) att.add(e.target.files);
            e.target.value = ""; // the same file can be chosen again
          }}
        />
      </div>
      <p id={hintId} className="mt-0.5 text-[12px] text-muted">
        Sent after the {noun} PDF. PDF, JPEG or PNG, up to {MAX_FILES} files, 10 MB each.
      </p>

      {att.items.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5" aria-label="Attached files">
          {att.items.map((x) => (
            <li key={x.key} className={cn("rounded border px-2.5 py-2", x.state === "error" ? "border-bad/40 bg-bad-bg" : "border-border bg-bg")}>
              <div className="flex items-center gap-2.5">
                {x.kind === "pdf" ? (
                  <FileText className="size-5 shrink-0 text-bad" strokeWidth={1.6} aria-hidden="true" />
                ) : (
                  <ImageIcon className="size-5 shrink-0 text-info" strokeWidth={1.6} aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-ink">{x.name}</span>
                  <span className="block text-[12px] text-muted">
                    {formatSize(x.size)}
                    {x.state === "uploading" && ` · Uploading ${x.progress}%`}
                  </span>
                </span>
                {x.state === "ready" && <CheckCircle2 className="size-4 shrink-0 text-ok" strokeWidth={2} aria-label="Uploaded" />}
                <IconButton label={`Remove ${x.name}`} onClick={() => att.remove(x.key)} className="size-7">
                  <X className="size-4" strokeWidth={1.8} />
                </IconButton>
              </div>
              {x.state === "uploading" && (
                <div
                  className="mt-1.5 h-1 overflow-hidden rounded-full bg-divider"
                  role="progressbar"
                  aria-label={`Uploading ${x.name}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={x.progress}
                >
                  <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.max(4, x.progress)}%` }} />
                </div>
              )}
              {x.error && (
                <p className="mt-1 text-[12px] text-bad" role="alert">
                  {x.error}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {att.error && (
        <p className="mt-1.5 text-[12px] text-bad" role="alert">
          {att.error}
        </p>
      )}
      {recipients > 1 && att.items.length > 0 && (
        <p className="mt-1.5 text-[12px] text-text-2">
          These files go to all {recipients} recipients in this send.
        </p>
      )}
    </div>
  );
}
