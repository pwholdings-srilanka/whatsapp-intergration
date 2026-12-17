import { redirect } from "next/navigation";

/** Document settings now live on the one Sync page, with invoices; old links land there. */
export const instant = false;

export default function Page() {
  redirect("/app/settings/sync");
}
