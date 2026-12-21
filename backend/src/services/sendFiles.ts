import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { decryptBytes, encryptBytes } from "../lib/crypto.js";
import { HttpError } from "../lib/errors.js";

/**
 * Extra files sent with a message: a PDF or an image (JPEG/PNG) from the user's computer, sent
 * after the document's own PDF. The browser uploads each file in parts (hosting in front of the
 * API caps request bodies at ~4.5 MB); each part is stored encrypted. A file belongs to one
 * organization and is used by one send (one batch); it is deleted once nothing in that batch is
 * still waiting to go, after Undo, or after 24 hours when it was never used.
 */

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_SEND = 3;
export const MAX_SEND_BYTES = 20 * 1024 * 1024;
/** Size of every part but the last. 3 MB is ~4 MB as base64 JSON: under the hosting limit. */
export const PART_BYTES = 3 * 1024 * 1024;
/** Uploads not yet used by a send, per company (a send window open in several tabs, say). */
export const MAX_PENDING_FILES = 10;

export type FileKind = "pdf" | "jpeg" | "png";
export const FILE_MIME: Record<FileKind, string> = { pdf: "application/pdf", jpeg: "image/jpeg", png: "image/png" };
const EXT: Record<FileKind, string> = { pdf: ".pdf", jpeg: ".jpg", png: ".png" };

export interface FileScope {
  companyId: string;
  orgId: string;
}

export interface SendFileView {
  id: string;
  name: string;
  kind: FileKind;
  size: number;
  received: number;
  /** Every part is in: the file can be attached to a send. */
  ready: boolean;
}

/** The file's real type from its first bytes (never from its name). */
export function sniffKind(head: Buffer): FileKind | null {
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  return null;
}

/** The type the name promises; null for anything else (.exe, .docx, no extension...). */
export function kindFromName(name: string): FileKind | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase();
  if (ext === "pdf") return "pdf";
  if (ext === "jpg" || ext === "jpeg") return "jpeg";
  if (ext === "png") return "png";
  return null;
}

/** A safe display name: no folders or control characters, at most 120 characters, the right extension. */
export function cleanFileName(raw: string, kind: FileKind): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  let stem = base
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/\.(pdf|jpe?g|png)$/i, "")
    .trim();
  if (!stem) stem = kind === "pdf" ? "document" : "image";
  const ext = EXT[kind];
  return `${stem.slice(0, 120 - ext.length)}${ext}`;
}

type Row = { id: string; name: string; kind: FileKind; size: number; received: number; batch_id: string | null };
const view = (r: Row): SendFileView => ({ id: r.id, name: r.name, kind: r.kind, size: r.size, received: r.received, ready: r.received === r.size });
const notFound = () => new HttpError(404, "File not found. Choose it again.");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Starts an upload: checks the name and size; the bytes follow in parts. */
export async function startUpload(db: Db, scope: FileScope, input: { name: string; size: number }): Promise<SendFileView> {
  const kind = kindFromName(input.name);
  if (!kind) throw new HttpError(400, "Choose a PDF, JPEG or PNG file.", { field: "file" });
  if (!Number.isInteger(input.size) || input.size < 1) throw new HttpError(400, "This file is empty.", { field: "file" });
  if (input.size > MAX_FILE_BYTES) throw new HttpError(400, "Files can be up to 10 MB.", { field: "file" });
  const { rows: n } = await db.query<{ n: number }>("select count(*)::int as n from send_files where company_id = $1 and batch_id is null", [
    scope.companyId,
  ]);
  if ((n[0]?.n ?? 0) >= MAX_PENDING_FILES) {
    throw new HttpError(409, "Too many files are waiting to be sent. Send or remove some first.", { field: "file" });
  }
  const { rows } = await db.query<Row>(
    `insert into send_files (company_id, org_id, name, kind, size) values ($1, $2, $3, $4, $5)
     returning id, name, kind, size, received, batch_id`,
    [scope.companyId, scope.orgId, cleanFileName(input.name, kind), kind, input.size],
  );
  return view(rows[0]!);
}

async function loadOwn(db: Db, scope: FileScope, fileId: string): Promise<Row> {
  if (!UUID.test(fileId)) throw notFound();
  const { rows } = await db.query<Row>(
    "select id, name, kind, size, received, batch_id from send_files where id = $1 and company_id = $2 and org_id = $3",
    [fileId, scope.companyId, scope.orgId],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** Adds the next part (in order). The first part decides the real type: anything else is refused. */
export async function addPart(db: Db, env: Env, scope: FileScope, fileId: string, input: { index: number; data: string }): Promise<SendFileView> {
  const f = await loadOwn(db, scope, fileId);
  if (f.batch_id) throw new HttpError(409, "This file is already being sent.");
  if (f.received === f.size) throw new HttpError(409, "This file is already uploaded.");
  const bytes = Buffer.from(input.data, "base64");
  const expected = Math.floor(f.received / PART_BYTES);
  if (input.index !== expected || f.received % PART_BYTES !== 0) {
    throw new HttpError(409, "The upload got out of step. Choose the file again.", { reason: "upload_out_of_step" });
  }
  const last = f.received + bytes.length === f.size;
  if (!bytes.length || bytes.length > PART_BYTES || f.received + bytes.length > f.size || (!last && bytes.length !== PART_BYTES)) {
    throw new HttpError(400, "The upload got out of step. Choose the file again.", { reason: "upload_out_of_step" });
  }

  let { kind, name } = f;
  if (input.index === 0) {
    const real = sniffKind(bytes);
    if (!real) {
      await db.query("delete from send_files where id = $1", [f.id]);
      throw new HttpError(400, "This file isn't a real PDF, JPEG or PNG. Choose another file.", { field: "file" });
    }
    if (real !== kind) {
      // e.g. a PNG saved as .jpg: send it as what it really is.
      kind = real;
      name = cleanFileName(name, real);
    }
  }

  const done = await db.tx(async (t) => {
    const { rows } = await t.query<Row>(
      `update send_files set received = received + $3, kind = $4, name = $5
        where id = $1 and received = $2 and batch_id is null
        returning id, name, kind, size, received, batch_id`,
      [f.id, f.received, bytes.length, kind, name],
    );
    if (!rows[0]) throw new HttpError(409, "The upload got out of step. Choose the file again.", { reason: "upload_out_of_step" });
    await t.query("insert into send_file_parts (file_id, idx, data) values ($1, $2, $3)", [f.id, input.index, encryptBytes(env.ENCRYPTION_KEY, bytes)]);
    return rows[0];
  });
  return view(done);
}

/** Removes an upload that no send has used yet. */
export async function removeUpload(db: Db, scope: FileScope, fileId: string) {
  if (!UUID.test(fileId)) throw notFound();
  const { rows } = await db.query(
    "delete from send_files where id = $1 and company_id = $2 and org_id = $3 and batch_id is null returning id",
    [fileId, scope.companyId, scope.orgId],
  );
  if (!rows[0]) throw notFound();
}

/** Checks the files chosen for a send: this organization's, fully uploaded, not used by another send, within the limits. */
export async function checkFilesForSend(db: Db, scope: FileScope, fileIds: string[]): Promise<string[]> {
  const ids = [...new Set(fileIds)];
  if (!ids.length) return [];
  if (ids.length > MAX_FILES_PER_SEND) throw new HttpError(400, `Attach at most ${MAX_FILES_PER_SEND} files.`, { field: "files" });
  if (ids.some((id) => !UUID.test(id))) throw notFound();
  const { rows } = await db.query<Row>(
    "select id, name, kind, size, received, batch_id from send_files where company_id = $1 and org_id = $2 and id = any($3::uuid[])",
    [scope.companyId, scope.orgId, ids],
  );
  if (rows.length !== ids.length) throw new HttpError(404, "A file is no longer available. Choose it again.", { field: "files" });
  if (rows.some((r) => r.received !== r.size)) throw new HttpError(409, "Wait until the files finish uploading.", { field: "files" });
  if (rows.some((r) => r.batch_id)) throw new HttpError(409, "A file was already sent with another message. Choose it again.", { field: "files" });
  if (rows.reduce((s, r) => s + r.size, 0) > MAX_SEND_BYTES) throw new HttpError(400, "The files can be up to 20 MB together.", { field: "files" });
  return ids;
}

/** Inside the queueing transaction: the files now belong to this batch. Fails if another send took one meanwhile. */
export async function bindFiles(t: Db, companyId: string, fileIds: string[], batchId: string) {
  if (!fileIds.length) return;
  const { rows } = await t.query(
    "update send_files set batch_id = $3 where company_id = $1 and id = any($2::uuid[]) and batch_id is null returning id",
    [companyId, fileIds, batchId],
  );
  if (rows.length !== fileIds.length) throw new HttpError(409, "A file was already sent with another message. Choose it again.", { field: "files" });
}

export interface BatchFile {
  name: string;
  kind: FileKind;
  bytes: Buffer;
}

/** The batch's files, decrypted, in the order they were added (memory only). */
export async function readBatchFiles(db: Db, env: Env, companyId: string, batchId: string): Promise<BatchFile[]> {
  const { rows: files } = await db.query<Row>(
    "select id, name, kind, size, received, batch_id from send_files where company_id = $1 and batch_id = $2 order by created_at, id",
    [companyId, batchId],
  );
  const out: BatchFile[] = [];
  for (const f of files) {
    const { rows: parts } = await db.query<{ data: Buffer }>("select data from send_file_parts where file_id = $1 order by idx", [f.id]);
    const bytes = Buffer.concat(parts.map((p) => decryptBytes(env.ENCRYPTION_KEY, Buffer.from(p.data))));
    if (bytes.length !== f.size) throw new Error("A file to send is incomplete");
    out.push({ name: f.name, kind: f.kind, bytes });
  }
  return out;
}

const PENDING = (alias: string) => `
  not exists (select 1 from invoices where company_id = ${alias}.company_id and send_batch_id = ${alias}.batch_id and send_status in ('queued', 'sending'))
  and not exists (select 1 from documents where company_id = ${alias}.company_id and send_batch_id = ${alias}.batch_id and send_status in ('queued', 'sending'))
  and not exists (select 1 from broadcasts where company_id = ${alias}.company_id and id = ${alias}.batch_id and status in ('sending', 'paused'))`;

/** Deletes the batch's files once nothing in it is still waiting to go (sent, failed or undone). */
export async function releaseBatchFiles(db: Db, companyId: string, batchId: string): Promise<number> {
  const { rows } = await db.query(`delete from send_files f where f.company_id = $1 and f.batch_id = $2 and ${PENDING("f")} returning id`, [
    companyId,
    batchId,
  ]);
  return rows.length;
}

/**
 * The periodic clean-up: uploads never used after 24 hours, files of batches with nothing left to
 * send (after an hour, in case a release was missed), and anything older than 7 days (30 days for
 * a broadcast still going: its daily limit can spread it over many days).
 */
export async function sweepSendFiles(db: Db): Promise<number> {
  const { rows } = await db.query(
    `delete from send_files f
      where (f.batch_id is null and f.created_at < now() - interval '24 hours')
         or (f.batch_id is not null and f.created_at < now() - interval '1 hour' and ${PENDING("f")})
         or (f.created_at < now() - interval '7 days'
             and not exists (select 1 from broadcasts b where b.company_id = f.company_id and b.id = f.batch_id and b.status in ('sending', 'paused')))
         or f.created_at < now() - interval '30 days'
      returning id`,
  );
  return rows.length;
}
