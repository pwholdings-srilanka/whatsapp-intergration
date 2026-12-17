import type { Metadata } from "next";
import { Suspense } from "react";
import { AdminLoginForm } from "@/components/auth/AdminLoginForm";
import { AuthSplitLayout } from "@/components/auth/AuthSplitLayout";
import { FormSkeleton } from "@/components/auth/FormSkeleton";

export const metadata: Metadata = { title: "Admin sign in", robots: { index: false } };

export default function AdminLoginPage() {
  return (
    <AuthSplitLayout tagline="Manage the companies that use your invoice portal.">
      <Suspense fallback={<FormSkeleton />}>
        <AdminLoginForm />
      </Suspense>
    </AuthSplitLayout>
  );
}
