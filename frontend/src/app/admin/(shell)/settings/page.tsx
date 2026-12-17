import type { Metadata } from "next";
import { AdminSettings } from "@/components/admin/AdminSettings";

export const metadata: Metadata = { title: "Settings" };

/** Browser-only admin area (AdminShell bails out of server rendering), so skip instant-navigation validation. */
export const instant = false;

export default function SettingsPage() {
  return <AdminSettings />;
}
