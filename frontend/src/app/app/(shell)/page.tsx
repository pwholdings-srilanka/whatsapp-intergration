import type { Metadata } from "next";
import { CompanyHome } from "@/components/company/CompanyHome";

export const metadata: Metadata = { title: "Home" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

export default function CompanyHomePage() {
  return <CompanyHome />;
}
