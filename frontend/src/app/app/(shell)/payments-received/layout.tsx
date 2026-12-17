import { Suspense, type ReactNode } from "react";
import { DocumentsWorkspace } from "@/components/company/documents/DocumentsWorkspace";

/** List and split view share one workspace, kept mounted while payments received open and close. */
export default function PaymentsReceivedLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense>
        <DocumentsWorkspace type="customerpayment" />
      </Suspense>
      {children}
    </>
  );
}
