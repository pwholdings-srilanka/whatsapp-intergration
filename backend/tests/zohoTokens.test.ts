import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/lib/errors.js";
import { forgetAccessToken, getAccessToken, setTokenRetryWaits } from "../src/lib/zoho.js";
import { resetZohoThrottle, ZohoApiError, ZohoBooksClient } from "../src/lib/zohoBooks.js";

/**
 * Access tokens are shared by the organizations of one Zoho sign-in (Zoho allows only a few new
 * tokens per refresh token every 10 minutes), and brief network failures are tried again.
 */

let tokenCalls: number;
let tokenReply: () => Response | Promise<Response>;

beforeEach(() => {
  tokenCalls = 0;
  tokenReply = () => Response.json({ access_token: `1000.access.${tokenCalls}`, expires_in: 3600 });
  setTokenRetryWaits([0, 0]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/oauth/v2/token")) {
        tokenCalls++;
        return tokenReply();
      }
      return new Response("not found", { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  setTokenRetryWaits([1500, 4000]);
});

let n = 0;
const signIn = () => ({ dc: "com" as const, clientId: "1000.C", clientSecret: "secret-value-123", refreshToken: `1000.refresh.unit.${++n}` });

describe("access tokens", () => {
  it("organizations sharing a sign-in share one access token, even when asking at the same moment", async () => {
    const s = signIn();
    const tokens = await Promise.all(["org-a", "org-b", "org-c"].map((org) => getAccessToken(`${org}-${n}`, s)));
    expect(new Set(tokens).size).toBe(1);
    expect(tokenCalls).toBe(1);
    expect(await getAccessToken(`org-a-${n}`, s)).toBe(tokens[0]);
    expect(tokenCalls).toBe(1);

    // Another sign-in gets its own token.
    await getAccessToken(`org-d-${n}`, signIn());
    expect(tokenCalls).toBe(2);
  });

  it("forgetting one organization's token refreshes the shared one", async () => {
    const s = signIn();
    await getAccessToken(`org-a-${n}`, s);
    forgetAccessToken(`org-a-${n}`);
    await getAccessToken(`org-b-${n}`, s);
    expect(tokenCalls).toBe(2);
  });

  it("reports Zoho's 'too many requests' answer as rate limiting, not as unreachable", async () => {
    tokenReply = () =>
      Response.json({ error: "Access Denied", error_description: "You have made too many requests continuously. Please try again after some time.", status: "failure" }, { status: 400 });
    const err = await getAccessToken("org-limited", signIn()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).extra.reason).toBe("rate_limited");
  });

  it("tries the token endpoint again after a network error, then gives up with the cause", async () => {
    let fails = 2;
    tokenReply = () => {
      if (fails-- > 0) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return Response.json({ access_token: "1000.access.ok", expires_in: 3600 });
    };
    expect(await getAccessToken("org-retry", signIn())).toBe("1000.access.ok");
    expect(tokenCalls).toBe(3);

    tokenReply = () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    };
    const err = await getAccessToken("org-down", signIn()).catch((e: unknown) => e);
    expect((err as HttpError).extra).toMatchObject({ reason: "unreachable", cause: "ENOTFOUND" });
  });
});

describe("Zoho Books requests", () => {
  beforeEach(() => resetZohoThrottle());

  const client = (fetchFn: typeof fetch) =>
    new ZohoBooksClient({ dc: "com", orgId: "60001", token: async () => "1000.access", fetch: fetchFn, sleep: async () => {}, minIntervalMs: 0 });

  it("tries again after a dropped connection", async () => {
    let calls = 0;
    const f = vi.fn(async () => {
      if (++calls === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return Response.json({ code: 0, invoices: [] });
    });
    expect(await client(f as unknown as typeof fetch).get("/invoices")).toMatchObject({ code: 0 });
    expect(calls).toBe(2);
  });

  it("gives up after a few tries and names the cause", async () => {
    const f = vi.fn(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const err = await client(f as unknown as typeof fetch).get("/invoices").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZohoApiError);
    expect((err as Error).message).toBe("Couldn't reach Zoho (timeout)");
    expect(f).toHaveBeenCalledTimes(3);
  });
});
