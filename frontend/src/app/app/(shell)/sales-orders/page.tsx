import type { Metadata } from "next";

export const metadata: Metadata = { title: "Sales orders" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

/** The list is drawn by the layout. */
export default function Page() {
  return null;
}
