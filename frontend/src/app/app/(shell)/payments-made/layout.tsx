import { Suspense, type ReactNode } from "react";
import { DocumentsWorkspace } from "@/components/company/documents/DocumentsWorkspace";

/** List and split view share one workspace, kept mounted while payments made open and close. */
export default function PaymentsMadeLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense>
        <DocumentsWorkspace type="vendorpayment" />
      </Suspense>
      {children}
    </>
  );
}
