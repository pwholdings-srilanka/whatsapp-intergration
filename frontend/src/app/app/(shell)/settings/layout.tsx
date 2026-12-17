import type { Metadata } from "next";
import { SettingsLayout } from "@/components/company/settings/SettingsLayout";

export const metadata: Metadata = { title: { template: "%s · Settings", default: "Settings" } };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

export default function Layout({ children }: LayoutProps<"/app/settings">) {
  return <SettingsLayout>{children}</SettingsLayout>;
}
