import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthSplitLayout } from "@/components/auth/AuthSplitLayout";
import { CompanyLoginForm } from "@/components/auth/CompanyLoginForm";
import { FormSkeleton } from "@/components/auth/FormSkeleton";

export const metadata: Metadata = { title: "Sign in" };

export default function LoginPage() {
  return (
    <AuthSplitLayout tagline="Send your invoices where your customers already are.">
      <Suspense fallback={<FormSkeleton />}>
        <CompanyLoginForm />
      </Suspense>
    </AuthSplitLayout>
  );
}
