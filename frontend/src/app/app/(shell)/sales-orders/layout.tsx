import { Suspense, type ReactNode } from "react";
import { DocumentsWorkspace } from "@/components/company/documents/DocumentsWorkspace";

/** List and split view share one workspace, kept mounted while sales orders open and close. */
export default function SalesOrdersLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense>
        <DocumentsWorkspace type="salesorder" />
      </Suspense>
      {children}
    </>
  );
}
