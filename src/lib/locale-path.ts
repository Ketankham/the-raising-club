import { routing } from "@/i18n/routing";

/** Strip a leading locale segment ("/es/dashboard" -> "/dashboard"). */
export function stripLocale(pathname: string): string {
  const seg = pathname.split("/")[1];
  if (seg && (routing.locales as readonly string[]).includes(seg)) {
    return pathname.slice(seg.length + 1) || "/";
  }
  return pathname;
}
