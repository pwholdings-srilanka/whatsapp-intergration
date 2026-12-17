/**
 * Cookie names set by the backend (HttpOnly, so client JS can't read their values).
 * One cookie per role, so the route guard knows which login page to send people to.
 * Keep in sync with backend session handling.
 */
export const SESSION_COOKIE = {
  admin: "wp_admin_session",
  company: "wp_company_session",
} as const;

export type Role = keyof typeof SESSION_COOKIE;
