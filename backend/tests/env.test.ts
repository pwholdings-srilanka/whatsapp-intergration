import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

const required = {
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  PASSCODE_PEPPER: "x".repeat(48),
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  SESSION_SECRET: "s".repeat(48),
};

describe("loadEnv", () => {
  it("applies defaults when only required values are set", () => {
    const env = loadEnv(required);
    expect(env.PORT).toBe(4000);
    expect(env.DATABASE_SSL).toBe(true);
    expect(env.COOKIE_SECURE).toBe(false);
    expect(env.LOGIN_MAX_FAILED_ATTEMPTS).toBe(5);
    expect(env.ADMIN_LOCKOUT_MINUTES).toBe(30);
    expect(env.DEFAULT_COUNTRY).toBe("LK");
  });

  it("parses booleans and numbers", () => {
    const env = loadEnv({ ...required, DATABASE_SSL: "false", COMPANY_SESSION_TTL_HOURS: "8" });
    expect(env.DATABASE_SSL).toBe(false);
    expect(env.COMPANY_SESSION_TTL_HOURS).toBe(8);
  });

  it("defaults COOKIE_SECURE to true in production and refuses false there", () => {
    expect(loadEnv({ ...required, NODE_ENV: "production" }).COOKIE_SECURE).toBe(true);
    expect(() => loadEnv({ ...required, NODE_ENV: "production", COOKIE_SECURE: "false" })).toThrow(/COOKIE_SECURE/);
  });

  it("rejects an encryption key that is not 32 bytes", () => {
    expect(() => loadEnv({ ...required, ENCRYPTION_KEY: "replace-me" })).toThrow(/ENCRYPTION_KEY/);
  });

  it("rejects a short admin bootstrap passcode", () => {
    expect(() => loadEnv({ ...required, ADMIN_BOOTSTRAP_PASSCODE: "1234" })).toThrow(/ADMIN_BOOTSTRAP_PASSCODE/);
  });
});
