import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { testEnv } from "./helpers.js";

const okDb: Db = { query: async () => ({ rows: [{ ok: 1 }] as never[] }), tx: (fn) => fn(okDb) };
const downDb: Db = { query: async () => Promise.reject(new Error("no db")), tx: (fn) => fn(downDb) };

describe("GET /api/health", () => {
  it("returns ok when the database answers", async () => {
    const res = await request(createApp({ env: testEnv(), db: okDb })).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", db: "up", jobs: "inline" });
  });

  it("returns 503 when the database is down", async () => {
    const res = await request(createApp({ env: testEnv(), db: downDb })).get("/api/health");
    expect(res.status).toBe(503);
  });

  it("sends CORS only to the app origin", async () => {
    const res = await request(createApp({ env: testEnv(), db: okDb })).get("/api/health").set("Origin", "http://localhost:3000");
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  });

  it("returns JSON 404 for unknown API routes", async () => {
    const res = await request(createApp({ env: testEnv(), db: okDb })).get("/api/nope");
    expect(res.status).toBe(404);
  });
});
