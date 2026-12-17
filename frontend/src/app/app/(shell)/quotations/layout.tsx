import { Suspense, type ReactNode } from "react";
import { DocumentsWorkspace } from "@/components/company/documents/DocumentsWorkspace";

/** List and split view share one workspace, kept mounted while quotations open and close. */
export default function QuotationsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense>
        <DocumentsWorkspace type="estimate" />
      </Suspense>
      {children}
    </>
  );
}
