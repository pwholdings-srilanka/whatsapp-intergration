"use client";

import { createContext, useContext } from "react";
import { ApiError } from "@/lib/api";
import type { AppStatus } from "@/lib/types";

export interface CompanyContextValue {
  status: AppStatus;
  /** Re-reads /api/app/status (after a settings change) so the top bar stays current. */
  refreshStatus: () => void;
}

export const CompanyContext = createContext<CompanyContextValue | null>(null);

export function useCompany(): CompanyContextValue {
  const v = useContext(CompanyContext);
  if (!v) throw new Error("useCompany must be used inside the company shell");
  return v;
}

/** Sends the user back to sign in when the company session is gone. Returns true if handled. */
export function handleCompanyAuthError(err: unknown, router: { replace: (url: string) => void }): boolean {
  if (err instanceof ApiError && err.status === 401) {
    router.replace("/login?reason=expired");
    return true;
  }
  return false;
}
