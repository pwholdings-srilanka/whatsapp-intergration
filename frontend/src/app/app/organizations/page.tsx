import type { Metadata } from "next";
import { Suspense } from "react";
import { OrgChooser } from "@/components/company/OrgChooser";

export const metadata: Metadata = { title: "Choose an organization", robots: { index: false } };

export default function OrganizationsPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#fafafe]" aria-hidden="true" />}>
      <OrgChooser />
    </Suspense>
  );
}
