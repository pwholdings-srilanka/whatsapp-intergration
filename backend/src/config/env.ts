import { z } from "zod";

/**
 * All server configuration is read and validated here, once, at startup.
 * Secrets never leave the backend and are never logged.
 * Keep in sync with backend/.env.example.
 */
const base64Key32 = z
  .string()
  .refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64-encoded");

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const int = (def: number, min = 1) => z.coerce.number().int().min(min).default(def);

const EnvSchema = z
  .object({
    // ── Server ──
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: int(4000),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    /**
     * Proxies in front of this API that add X-Forwarded-For (used for the client IP in login
     * lockout). 1 = one proxy (local Next.js rewrite, or one host load balancer).
     */
    TRUST_PROXY_HOPS: int(1, 0),

    // ── URLs ──
    /** Public URL of the Next.js app; the only origin CORS allows. */
    APP_ORIGIN: z.url().default("http://localhost:3000"),
    /** Public base URL of this API (Zoho OAuth callback / WhatsApp webhook URLs). */
    API_PUBLIC_URL: z.url().default("http://localhost:4000"),

    // ── Database ──
    DATABASE_URL: z.string().min(1),
    DATABASE_SSL: bool.default(true),
    /**
     * PEM CA certificate for the database (Supabase → Database settings → SSL certificate).
     * When set, the server certificate is verified; otherwise TLS is used without verifying it.
     * Newlines may be written as \n.
     */
    DATABASE_CA_CERT: z
      .string()
      .optional()
      .transform((v) => (v?.trim() ? v.replace(/\\n/g, "\n") : undefined)),
    /**
     * Most connections this process opens: the API pool and pg-boss. Two processes on one
     * database must fit the Supabase session pooler together (15 on the smallest plan).
     */
    DATABASE_POOL_MAX: int(10),
    JOBS_POOL_MAX: int(3),

    // ── Secrets ──
    PASSCODE_PEPPER: z.string().min(32, "use at least 32 random bytes"),
    ENCRYPTION_KEY: base64Key32,
    /** HMAC key that signs session cookies (JWT). Rotating it signs everyone out. */
    SESSION_SECRET: z.string().min(32, "use at least 32 random bytes"),
    ADMIN_BOOTSTRAP_PASSCODE: z
      .string()
      .regex(/^\d{8,12}$/, "admin passcode must be 8-12 digits")
      .optional(),

    // ── Sessions ──
    /** Secure flag on session cookies. Defaults to true in production. */
    COOKIE_SECURE: bool.optional(),
    ADMIN_SESSION_TTL_MINUTES: int(120),
    COMPANY_SESSION_TTL_HOURS: int(12),
    /** Seconds the session check is kept in memory (0 = off). Changes made in the API clear it at once. */
    SESSION_CACHE_SECONDS: int(30, 0),

    // ── Login lockout ──
    LOGIN_MAX_FAILED_ATTEMPTS: int(5),
    LOGIN_WINDOW_MINUTES: int(15),
    COMPANY_LOCKOUT_MINUTES: int(15),
    ADMIN_LOCKOUT_MINUTES: int(30),
    GLOBAL_FAILED_LOGINS_PER_MINUTE: int(100),
    GLOBAL_LOCKOUT_MINUTES: int(5),

    // ── Locale ──
    /** ISO country used to normalize local phone numbers to E.164 (LK → +94). */
    DEFAULT_COUNTRY: z.string().regex(/^[A-Z]{2}$/).default("LK"),
    DEFAULT_CURRENCY: z.string().regex(/^[A-Z]{3}$/).default("LKR"),
    /** Time zone for "today", "overdue" and the dashboard's days (IANA name). */
    APP_TIMEZONE: z
      .string()
      .refine((tz) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      }, "must be an IANA time zone such as Asia/Colombo")
      .default("Asia/Colombo"),

    // ── WhatsApp / Zoho ──
    /** Test messages a company may send per hour from Settings. */
    WA_TEST_MESSAGES_PER_HOUR: int(5),
    /** Minutes between automatic syncs (0 = off). Under 60 it should divide the hour (15, 20, 30). */
    ZOHO_SYNC_INTERVAL_MINUTES: int(30, 0),
    /** Run background job workers (sync, sending) in this process. false = only enqueue. */
    WORKERS_ENABLED: bool.default(true),
    /**
     * Open WhatsApp links in this process. false = no link is opened, restored or logged out here,
     * for a second instance (e.g. localhost) on the live database: two processes holding the
     * same WhatsApp session push each other off.
     */
    WHATSAPP_ENABLED: bool.default(true),
    /** Seconds before a queued send really starts, so "Undo" works. */
    WA_SEND_UNDO_SECONDS: int(8, 0),
    /** Sends from one company go one at a time, a random 10-20 s apart (lowers the risk of a ban). */
    WA_SEND_MIN_GAP_SECONDS: int(10, 1),
    WA_SEND_MAX_GAP_SECONDS: int(20, 1),
    /**
     * Invoices and documents in a row before a break (0 = no breaks): after that many sends with no
     * pause of about WA_SEND_BREAK_MINUTES between them, the next waits for one (±1/6 at random).
     */
    WA_SEND_BATCH_SIZE: int(30, 0),
    WA_SEND_BREAK_MINUTES: int(60, 1),
    /** Invoices one company may send in any 24 hours. */
    WA_DAILY_SEND_LIMIT: int(200),

    // ── Broadcasts (same WhatsApp number as invoices: paced to lower the risk of a ban) ──
    /** Broadcast messages one company may send in any 24 hours (on top of invoices). */
    BROADCAST_DAILY_LIMIT: int(100),
    /** Messages per batch (each batch ±1/6 at random), then a break of about BROADCAST_BREAK_MINUTES. */
    BROADCAST_BATCH_SIZE: int(30),
    BROADCAST_BREAK_MINUTES: int(60),
    /** Random gap between two broadcast messages. */
    BROADCAST_MIN_GAP_SECONDS: int(30),
    BROADCAST_MAX_GAP_SECONDS: int(90),
    /** Broadcasts go out only between these hours (APP_TIMEZONE): from START:00 up to END:00. */
    BROADCAST_START_HOUR: int(8, 0),
    BROADCAST_END_HOUR: int(20, 1),
    /** Failed messages in a row that pause a broadcast. */
    BROADCAST_PAUSE_AFTER_FAILURES: int(5),
  })
  .refine((e) => e.BROADCAST_MAX_GAP_SECONDS >= e.BROADCAST_MIN_GAP_SECONDS, {
    message: "must be at least BROADCAST_MIN_GAP_SECONDS",
    path: ["BROADCAST_MAX_GAP_SECONDS"],
  })
  .refine((e) => e.BROADCAST_START_HOUR < e.BROADCAST_END_HOUR && e.BROADCAST_END_HOUR <= 24, {
    message: "must be after BROADCAST_START_HOUR and at most 24",
    path: ["BROADCAST_END_HOUR"],
  })
  .refine((e) => e.WA_SEND_MAX_GAP_SECONDS >= e.WA_SEND_MIN_GAP_SECONDS, {
    message: "must be at least WA_SEND_MIN_GAP_SECONDS",
    path: ["WA_SEND_MAX_GAP_SECONDS"],
  })
  .transform((e) => ({ ...e, COOKIE_SECURE: e.COOKIE_SECURE ?? e.NODE_ENV === "production" }));

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    // Print only variable names and problems, never values.
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  if (parsed.data.NODE_ENV === "production" && !parsed.data.COOKIE_SECURE) {
    throw new Error("Invalid environment configuration:\n  - COOKIE_SECURE: must be true in production");
  }
  return parsed.data;
}
