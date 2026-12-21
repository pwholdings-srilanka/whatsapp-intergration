import { randomUUID } from "node:crypto";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { ZodError } from "zod";
import type { Env } from "./config/env.js";
import type { Db } from "./db/db.js";
import { HttpError } from "./lib/errors.js";
import { adminRouter } from "./routes/admin.js";
import { authRouter } from "./routes/auth.js";
import { appRouter, zohoCallbackRouter } from "./routes/app.js";
import { healthRouter } from "./routes/health.js";
import { InlineJobs } from "./services/jobs.js";
import type { JobQueue } from "./services/sync.js";
import { WaSessions } from "./services/waSessions.js";

export interface AppDeps {
  env: Env;
  db: Db;
  /** WhatsApp linked-device sessions; tests inject one with a fake socket. */
  wa?: WaSessions;
  /** Background job queue (pg-boss in production); defaults to running syncs in-process. */
  jobs?: JobQueue;
}

/**
 * Bodies parsed with a larger limit by their own route, after the session check: upload parts of
 * a file sent with a message, an Excel file of numbers, and a broadcast's list of numbers.
 */
const UPLOAD_PART_PATH = /^\/api\/app\/(send-files\/[^/]+\/parts|broadcast\/import|broadcasts)$/;

/**
 * CSRF guard: state-changing requests must be JSON. Browsers can't send a cross-site
 * JSON request without a CORS preflight (which only APP_ORIGIN passes), and the
 * session cookies are SameSite=Strict on top of that.
 */
const requireJson: RequestHandler = (req, _res, next) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !req.is("application/json")) {
    return next(new HttpError(415, "Requests must be JSON."));
  }
  next();
};

export function createApp({ env, db, wa, jobs }: AppDeps) {
  const app = express();
  const sessions = wa ?? new WaSessions(db, env, console);
  const queue: JobQueue = jobs ?? new InlineJobs(db, env);

  app.disable("x-powered-by");
  // Real client IP behind the Next.js rewrite / hosting proxies (used for login lockout).
  app.set("trust proxy", env.TRUST_PROXY_HOPS);

  app.use(helmet());
  app.use(cors({ origin: env.APP_ORIGIN, credentials: true, exposedHeaders: ["X-Session-Expires-At"] }));
  // Upload parts of files sent with a message are larger; their route parses them itself, after
  // the session check (routes/app.ts), so a stranger can't make the API read 4 MB bodies.
  const json = express.json({ limit: "100kb" });
  app.use((req, res, next) => (UPLOAD_PART_PATH.test(req.path) ? next() : json(req, res, next)));
  app.use(cookieParser());
  app.use(
    pinoHttp({
      level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL,
      // A request id on every log line and in the X-Request-Id response header, so a user's
      // report can be matched to the logs. Ids sent by the client are not trusted.
      genReqId: (_req, res) => {
        const id = randomUUID();
        res.setHeader("X-Request-Id", id);
        return id;
      },
      // Never log credentials: strip auth headers, cookies and request bodies (passcodes).
      redact: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'],
      serializers: {
        // The OAuth callback carries a one-time code and state: never log those.
        req(req: { url?: string; query?: unknown }) {
          if (req.url?.startsWith("/api/zoho/")) {
            req.url = req.url.split("?")[0];
            req.query = undefined;
          }
          return req;
        },
      },
    }),
  );
  app.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  app.use(
    "/api/health",
    healthRouter(
      async () => (await db.query<{ ok: number }>("select 1 as ok")).rows[0]?.ok === 1,
      () => queue.health?.() ?? "inline",
    ),
  );
  app.use("/api", requireJson);
  app.use("/api/auth", authRouter(env, db));
  app.use("/api/admin", adminRouter(env, db, sessions));
  app.use("/api/app", appRouter(env, db, sessions, queue));
  app.use("/api/zoho", zohoCallbackRouter(env, db));

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    if (err instanceof HttpError) {
      if (err.status === 429 && typeof err.extra.retryAfterSeconds === "number") {
        res.setHeader("Retry-After", String(err.extra.retryAfterSeconds));
      }
      return res.status(err.status).json({ error: err.message, ...err.extra });
    }
    if (err instanceof ZodError) {
      const first = err.issues[0];
      return res.status(400).json({
        error: first?.message ?? "Invalid request.",
        field: first?.path.join("."),
      });
    }
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON." });
    }
    req.log?.error({ err }, "unhandled error");
    // The request id lets support find this error in the logs; no internals are sent.
    res.status(500).json({ error: "Something went wrong. Please try again.", requestId: String(req.id ?? "") || undefined });
  };
  app.use(onError);

  return app;
}
