import { Suspense, type ReactNode } from "react";
import { InvoicesWorkspace } from "@/components/company/invoices/InvoicesWorkspace";

/**
 * The list and the split view share one workspace, kept mounted while invoices open and close
 * (so the list, its scroll and its selection stay put). The pages under it render nothing.
 */
export default function InvoicesLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense>
        <InvoicesWorkspace />
      </Suspense>
      {children}
    </>
  );
}
