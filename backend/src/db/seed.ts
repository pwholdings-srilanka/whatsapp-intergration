/**
 * DEV-ONLY seed: admin passcode 12345678 (if none is set yet) and 3 demo companies.
 * Prints the demo companies' passcodes once. Refuses to run in production.
 *
 * Usage: npm run db:seed
 */
import { loadEnv } from "../config/env.js";
import { lookupHash } from "../lib/passcode.js";
import { createCompany } from "../services/companies.js";
import { pgDb } from "./db.js";
import { closePool, getPool } from "./pool.js";

const DEV_ADMIN_PASSCODE = "12345678";
const DEMO = [
  { name: "Acme Traders", contactName: "Nimal Perera", contactPhone: "+94771234567" },
  { name: "Lanka Hardware", contactName: "Kumari Silva", contactPhone: "+94712345678" },
  { name: "Ceylon Spice Co.", contactName: "Ruwan Fernando", contactPhone: "+94701234567", notes: "Demo company" },
];

async function main() {
  const env = loadEnv();
  if (env.NODE_ENV === "production") throw new Error("Refusing to seed: NODE_ENV=production.");
  const db = pgDb(getPool(env));

  const admin = await db.query(
    "insert into admin_settings (id, admin_passcode_lookup) values (1, $1) on conflict (id) do nothing returning id",
    [lookupHash(env.PASSCODE_PEPPER, DEV_ADMIN_PASSCODE)],
  );
  console.log(admin.rows.length ? `Admin passcode set to ${DEV_ADMIN_PASSCODE}` : "Admin passcode already set (unchanged)");

  for (const c of DEMO) {
    const exists = await db.query("select 1 from companies where name = $1", [c.name]);
    if (exists.rows.length) {
      console.log(`- ${c.name}: already exists (skipped)`);
      continue;
    }
    const { passcode } = await createCompany(db, env, c, { mode: "auto" });
    console.log(`- ${c.name}: passcode ${passcode}`);
  }
}

main()
  .catch((err) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(closePool);
