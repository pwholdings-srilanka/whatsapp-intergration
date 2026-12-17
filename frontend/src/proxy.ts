import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE } from "@/lib/session";

/**
 * Optimistic route guard: redirects to the right login page when the role's
 * session cookie is missing. The backend still validates every request
 * (`/api/auth/session`); this only avoids flashing protected pages.
 */
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  const isAdminArea = pathname === "/admin" || (pathname.startsWith("/admin/") && pathname !== "/admin/login");
  const isCompanyArea = pathname === "/app" || pathname.startsWith("/app/");

  if (isAdminArea && !request.cookies.has(SESSION_COOKIE.admin)) {
    return NextResponse.redirect(new URL("/admin/login", request.url));
  }
  if (isCompanyArea && !request.cookies.has(SESSION_COOKIE.company)) {
    const url = new URL("/login", request.url);
    if (pathname !== "/app") url.searchParams.set("next", pathname + search);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/admin/:path*", "/app/:path*"],
};
