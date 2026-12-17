import type { NextConfig } from "next";

/**
 * The browser only ever talks to this Next.js origin. `/api/*` is proxied to the
 * Express backend, so the session cookie can be HttpOnly + Secure + SameSite=Strict
 * (same origin) and the backend URL never appears in client code.
 */
const API_INTERNAL_URL = process.env.API_INTERNAL_URL ?? "http://localhost:4000";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  reactCompiler: true,
  poweredByHeader: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    // Pages only: /api/* responses get their headers from the backend (helmet).
    // No script-src here: Next.js inline scripts would need nonces, which turns off static
    // rendering. These directives stop clickjacking, <base> hijacks and form posts elsewhere.
    const security = [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
      ...(process.env.NODE_ENV === "production"
        ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
        : []),
    ];
    return [{ source: "/((?!api/).*)", headers: security }];
  },
  async redirects() {
    // Redirect at the routing layer (no page render), so prerender validation has nothing to fail on.
    return [
      { source: "/", destination: "/login", permanent: false },
      { source: "/admin", destination: "/admin/companies", permanent: false },
      { source: "/app/settings", destination: "/app/settings/whatsapp", permanent: false },
      { source: "/app/settings/template", destination: "/app/settings/templates", permanent: false },
      // Sidebar short links: one settings area, no duplicate screens.
      { source: "/app/templates", destination: "/app/settings/templates", permanent: false },
      { source: "/app/whatsapp", destination: "/app/settings/whatsapp", permanent: false },
    ];
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_INTERNAL_URL}/api/:path*` }];
  },
};

export default nextConfig;
