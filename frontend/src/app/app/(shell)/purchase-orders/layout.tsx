import { Suspense, type ReactNode } from "react";
import { DocumentsWorkspace } from "@/components/company/documents/DocumentsWorkspace";

/** List and split view share one workspace, kept mounted while purchase orders open and close. */
export default function PurchaseOrdersLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Suspense>
        <DocumentsWorkspace type="purchaseorder" />
      </Suspense>
      {children}
    </>
  );
}
