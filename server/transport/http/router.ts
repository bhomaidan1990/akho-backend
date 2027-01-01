export type HttpRoute = "healthz" | "pairing" | "api" | "unknown";

export function matchRoute(
  pathname: string,
  method: string | undefined,
): HttpRoute {
  if (pathname === "/healthz") return "healthz";
  if (pathname === "/api/pairing/exchange") return "pairing";
  if (pathname.startsWith("/api/") && method) return "api";
  return "unknown";
}
