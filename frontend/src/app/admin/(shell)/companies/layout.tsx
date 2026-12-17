import type { Metadata } from "next";
import { CompaniesWorkspace } from "@/components/admin/CompaniesWorkspace";

export const metadata: Metadata = { title: "Companies" };

/** Browser-only admin area (AdminShell bails out of server rendering), so skip instant-navigation validation. */
export const instant = false;

/**
 * The workspace lives in the layout so the list (filters, scroll, selection) survives
 * opening /admin/companies/:id; the page segment itself renders nothing.
 */
export default function CompaniesLayout({ children }: LayoutProps<"/admin/companies">) {
  return (
    <>
      <CompaniesWorkspace />
      {children}
    </>
  );
}
