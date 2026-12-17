"use client";

import { createContext, useContext } from "react";

export interface AdminContextValue {
  /** Global top-bar search text (companies). */
  search: string;
  setSearch: (q: string) => void;
  /** Opens the "New company" modal from anywhere in the admin area. */
  openNewCompany: () => void;
  /** Bumped after any company change, so lists refetch. */
  dataVersion: number;
  bumpData: () => void;
}

export const AdminContext = createContext<AdminContextValue | null>(null);

export function useAdmin(): AdminContextValue {
  const v = useContext(AdminContext);
  if (!v) throw new Error("useAdmin must be used inside the admin shell");
  return v;
}
