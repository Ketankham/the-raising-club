import { NextResponse, type NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { routing } from "@/i18n/routing";
import { updateSession } from "@/lib/supabase/middleware";
import { isBetaLocked } from "@/lib/beta";

const handleI18nRouting = createMiddleware(routing);

/**
 * Next 16 Proxy (formerly Middleware). Two jobs only — kept optimistic and
 * DB-free per the Proxy guidance; the onboarding-completion + role checks that
 * need the database live in server layouts.
 *
 *   1. Refresh the Supabase session on every matched request.
 *   2. Optimistic redirect: routes that need a *permanent* signed-in user send
 *      anonymous / signed-out visitors to /sign-in (preserving where they were
 *      headed). /onboarding is intentionally open so the wizard can create an
 *      anonymous session itself.
 */

// Routes that require a signed-in user. NOTE: /profile is intentionally absent
// so /profile/[id] stays publicly shareable; the own /profile page guards itself.
const PROTECTED_PREFIXES = ["/dashboard", "/admin", "/connect"];

export async function proxy(request: NextRequest) {
  // Routes under /api/ that live outside [locale] must bypass i18n rewriting —
  // next-intl rewrites them to /en/api/... which 404s because no such file exists.
  // API routes don't serve localized HTML so locale middleware adds no value here.
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.next();
  }

  // 1. Run i18n routing first (handles locale prefix, adds locale cookie)
  const i18nResponse = handleI18nRouting(request);

  // 2. Refresh Supabase session with i18n response as base
  const { response, user } = await updateSession(request, i18nResponse);

  // Get pathname — i18n middleware preserves it, so we check against the original
  let { pathname } = request.nextUrl;
  // Strip locale prefix if present for route matching
  const firstSegment = pathname.split("/")[1];
  const urlLocale = routing.locales.includes(firstSegment as (typeof routing.locales)[number])
    ? firstSegment
    : null;
  if (urlLocale) {
    pathname = pathname.slice(`/${urlLocale}`.length) || "/";
  }
  // Keep the visitor's language on redirects we issue (default locale is unprefixed).
  const localePrefix = urlLocale && urlLocale !== routing.defaultLocale ? `/${urlLocale}` : "";

  // Beta lock (LIVE only): block the signup wizard so no new accounts are
  // created. Sign-in stays open for existing users. The redirect happens before
  // the wizard runs, so no anonymous account is ever created.
  // People who already have an account (e.g. registered through an event, or
  // signed up and awaiting email confirmation) must still be able to FINISH
  // onboarding — only a brand-new visitor (no session, or a bare anonymous
  // session with no email attached) is sent to /beta.
  const hasAccount =
    !!user && (!user.is_anonymous || !!user.email || !!(user as { new_email?: string }).new_email);
  if (
    isBetaLocked() &&
    !hasAccount &&
    (pathname === "/onboarding" || pathname.startsWith("/onboarding/"))
  ) {
    const url = request.nextUrl.clone();
    url.pathname = `${localePrefix}/beta`;
    url.search = "";
    return NextResponse.redirect(url);
  }

  const needsAuth = PROTECTED_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );

  // Optimistic gate: only bounce when there's no session at all. We do NOT
  // bounce anonymous users here — with email confirmation ON a freshly
  // registered user stays anonymous until they confirm, and must still reach
  // their dashboard. Page-level server guards do the real role/completion check.
  if (needsAuth && !user) {
    const url = request.nextUrl.clone();
    url.pathname = `${localePrefix}/sign-in`;
    url.search = "";
    url.searchParams.set("next", pathname + request.nextUrl.search);
    return NextResponse.redirect(url);
  }

  return response;
}

export const config = {
  // Run on everything except static assets and image optimizer.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|images/|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico|woff2?)$).*)"],
};
