import type { Metadata } from "next";
import { Suspense } from "react";
import { CompanyShell } from "@/components/company/CompanyShell";

export const metadata: Metadata = { robots: { index: false } };

function ShellFallback() {
  return (
    <div className="flex min-h-screen" aria-hidden="true">
      <div className="hidden w-16 bg-pane-dark md:block xl:w-[232px]" />
      <div className="flex-1">
        <div className="h-16 border-b border-border bg-surface" />
      </div>
    </div>
  );
}

export default function CompanyShellLayout({ children }: LayoutProps<"/app">) {
  return (
    <Suspense fallback={<ShellFallback />}>
      <CompanyShell>{children}</CompanyShell>
    </Suspense>
  );
}
