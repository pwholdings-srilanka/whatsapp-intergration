import { Router } from "express";

/**
 * GET /api/health: 200 while the database answers (503 otherwise). `jobs` reports the
 * background queue (sync, sending) so monitoring can alert on it without restarting the API.
 */
export function healthRouter(checkDb: () => Promise<boolean>, jobs: () => "up" | "down" | "inline" = () => "inline") {
  const router = Router();

  router.get("/", async (req, res) => {
    let db = false;
    try {
      db = await checkDb();
    } catch (err) {
      // Log the cause server-side only (pg errors never include the password).
      req.log?.warn({ err }, "health check: database unreachable");
      db = false;
    }
    const queue = jobs();
    res.status(db ? 200 : 503).json({
      status: db && queue !== "down" ? "ok" : "degraded",
      db: db ? "up" : "down",
      jobs: queue,
    });
  });

  return router;
}
