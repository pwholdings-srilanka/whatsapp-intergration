import readXlsxFile from "read-excel-file/node";
import { HttpError } from "../lib/errors.js";
import { normalizePhone } from "../lib/phone.js";
import { MAX_RECIPIENTS } from "./broadcast.js";

/**
 * Mobile numbers from an uploaded Excel (.xlsx) or CSV file, for a broadcast. Nothing is stored:
 * the file is read in memory and the numbers go back to the browser, which checks them on
 * WhatsApp and sends them with the broadcast.
 *
 * With a header row naming a phone column ("Mobile", "Phone", "WhatsApp", "Contact No"...), only
 * those columns are read, and a "Name"/"Customer" column gives {name}. Without one, every cell is
 * searched for numbers (a cell can hold several: "077 123 4567 / 071 234 5678").
 */

export const MAX_IMPORT_BYTES = 3 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 20_000;
const MAX_SHEETS = 10;
const MAX_INVALID_LISTED = 50;

export interface ImportedNumber {
  phone: string;
  name: string | null;
}

export interface ImportResult {
  rows: number;
  /** Distinct mobile numbers, in file order (at most MAX_RECIPIENTS). */
  numbers: ImportedNumber[];
  /** Number-like text that isn't a mobile number (at most 50 listed). */
  invalid: string[];
  invalidCount: number;
  duplicates: number;
  /** More numbers than one broadcast can take: the rest were left out. */
  truncated: boolean;
  /** The columns the numbers were read from, when a header row named them. */
  phoneColumns: string[];
  nameColumn: string | null;
}

type Cell = string | number | boolean | Date | null | undefined;

const PHONE_HEADER = /phone|mobile|whats\s*app|\btel\b|telephone|contact\s*(no|number|#)|cell|\bnumbers?\b|\bno\.?$/i;
const NAME_HEADER = /name|customer|client|vendor|supplier|company/i;
/** Something that could be a phone number: 7-15 digits with the usual separators. */
const CANDIDATE = /(?:\+|\b00)?\d[\d\s().-]{5,20}\d/g;

/** The file's rows (all sheets, as text). Refuses anything that isn't .xlsx or CSV. */
export async function readRows(name: string, bytes: Buffer): Promise<Cell[][]> {
  if (!bytes.length) throw new HttpError(400, "The file is empty.", { field: "file" });
  if (bytes.length > MAX_IMPORT_BYTES) throw new HttpError(400, "The file can be up to 3 MB. Keep only the columns with names and numbers.", { field: "file" });
  const head = bytes.subarray(0, 4);
  if (head.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    throw new HttpError(400, "Old Excel files (.xls) can't be read. In Excel, choose Save As → Excel Workbook (.xlsx).", { field: "file" });
  }
  if (head.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    try {
      const sheets = await readXlsxFile(bytes, { parseNumber: (s: string) => s as unknown as number, worker: false });
      return sheets.slice(0, MAX_SHEETS).flatMap((s) => s.data as Cell[][]);
    } catch {
      throw new HttpError(400, "This file couldn't be read as an Excel workbook. Save it as .xlsx and try again.", { field: "file" });
    }
  }
  if (/\.(csv|txt)$/i.test(name) || !bytes.subarray(0, 512).includes(0)) return parseCsv(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  throw new HttpError(400, "Choose an Excel (.xlsx) or CSV file.", { field: "file" });
}

/** CSV with quotes ("a, b"), commas, semicolons or tabs as separators. */
export function parseCsv(text: string): Cell[][] {
  const firstLine = text.slice(0, text.indexOf("\n") >>> 0);
  const sep = [",", ";", "\t"].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0]!;
  const rows: Cell[][] = [];
  let row: Cell[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && !cell) quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length > MAX_IMPORT_ROWS) break;
    } else cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

const text = (v: Cell) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/** Finds the mobile numbers in the rows. `country` reads local numbers (0771234567). */
export function extractNumbers(rows: Cell[][], country: string): ImportResult {
  if (rows.length > MAX_IMPORT_ROWS) throw new HttpError(400, `The file can have up to ${MAX_IMPORT_ROWS.toLocaleString("en")} rows.`, { field: "file" });

  // A header row: the first row with a cell naming a phone column, among the first 5.
  let headerAt = -1;
  let phoneCols: number[] = [];
  let nameCol = -1;
  for (let i = 0; i < Math.min(5, rows.length); i++) {
    const cells = rows[i]!.map(text);
    const phones = cells.map((c, j) => (c && c.length <= 40 && PHONE_HEADER.test(c) && !/\d{5}/.test(c) ? j : -1)).filter((j) => j >= 0);
    if (phones.length) {
      headerAt = i;
      phoneCols = phones;
      nameCol = cells.findIndex((c, j) => !phones.includes(j) && c.length <= 40 && NAME_HEADER.test(c));
      break;
    }
  }
  const header = headerAt >= 0 ? rows[headerAt]!.map(text) : [];

  const seen = new Set<string>();
  const numbers: ImportedNumber[] = [];
  const invalid: string[] = [];
  let invalidCount = 0;
  let duplicates = 0;
  let truncated = false;

  for (let i = headerAt + 1; i < rows.length; i++) {
    const row = rows[i]!;
    const name = nameCol >= 0 ? text(row[nameCol]).replace(/\s+/g, " ").slice(0, 200) || null : null;
    const cells = phoneCols.length ? phoneCols.map((j) => row[j]) : row;
    for (const cell of cells) {
      if (cell instanceof Date || typeof cell === "boolean") continue;
      for (const m of text(cell).matchAll(CANDIDATE)) {
        const raw = m[0];
        const digits = raw.replace(/\D/g, "");
        if (digits.length < 7 || digits.length > 15) continue;
        const p = normalizePhone(raw, country);
        if (p.status !== "ok") {
          // Without a phone column, other numbers (amounts, ids) aren't reported as bad numbers.
          if (phoneCols.length) {
            invalidCount++;
            if (invalid.length < MAX_INVALID_LISTED) invalid.push(raw.trim().slice(0, 40));
          }
          continue;
        }
        if (seen.has(p.e164!)) {
          duplicates++;
          continue;
        }
        if (numbers.length >= MAX_RECIPIENTS) {
          truncated = true;
          continue;
        }
        seen.add(p.e164!);
        numbers.push({ phone: p.e164!, name });
      }
    }
  }

  return {
    rows: Math.max(0, rows.length - (headerAt + 1)),
    numbers,
    invalid,
    invalidCount,
    duplicates,
    truncated,
    phoneColumns: phoneCols.map((j) => header[j]!).filter(Boolean),
    nameColumn: nameCol >= 0 ? header[nameCol]! : null,
  };
}

export async function importNumbers(name: string, bytes: Buffer, country: string): Promise<ImportResult> {
  const result = extractNumbers(await readRows(name, bytes), country);
  if (!result.numbers.length) {
    throw new HttpError(400, "No mobile numbers were found in this file. Put them in a column named Mobile or Phone.", { field: "file" });
  }
  return result;
}
