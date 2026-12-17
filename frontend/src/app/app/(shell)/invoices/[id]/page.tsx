import type { Metadata } from "next";

export const metadata: Metadata = { title: "Invoice" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

/** The split view is drawn by the invoices layout (it reads the id from the path). */
export default function Page() {
  return null;
}
