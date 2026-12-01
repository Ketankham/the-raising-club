/**
 * Open-redirect guard for `?next=` style parameters. Only same-site absolute
 * paths are allowed: a single leading "/" — not "//host" or "/\host"
 * (browsers treat both as protocol-relative), no scheme, no control chars.
 * Isomorphic (no Node/DOM APIs) so client components can use it too.
 */
export function safeNextPath(next: string | null | undefined, fallback = "/dashboard"): string {
  if (typeof next !== "string") return fallback;
  const value = next.trim();
  if (!value.startsWith("/")) return fallback;
  if (value.startsWith("//") || value.startsWith("/\\")) return fallback;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return fallback;
  return value;
}
