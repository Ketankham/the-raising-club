import type { Metadata } from "next";
import { cookies } from "next/headers";
import localFont from "next/font/local";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import { notFound } from "next/navigation";
import { routing } from "@/i18n/routing";
import "../globals.css";
import { FeedbackWidget } from "@/components/feedback/feedback-widget";
import { AppFrame } from "@/components/app/app-frame";
import { BetaBanner } from "@/components/beta-banner";
import { OnboardingBanner } from "@/components/onboarding-banner";
import { ErrorBoundary } from "@/components/error-boundary";
import { GlobalErrorHandler } from "@/components/global-error-handler";
import { isBetaLocked } from "@/lib/beta";
import { createClient } from "@/lib/supabase/server";

// Self-hosted (latin, variable-weight woff2 from Google Fonts, in src/app/fonts)
// so builds never download fonts: next/font/google's build-time fetch failed
// intermittently on Vercel ("Can't resolve …/internal/font/google/font").
// Same families, weights, styles and CSS variables as before.
const dmSans = localFont({
  variable: "--font-dm-sans",
  src: [{ path: "../fonts/dm-sans-latin.woff2", weight: "400 700", style: "normal" }],
  display: "swap",
  fallback: ["system-ui", "sans-serif"],
});

const playfair = localFont({
  variable: "--font-playfair",
  src: [
    { path: "../fonts/playfair-display-latin.woff2", weight: "400 700", style: "normal" },
    { path: "../fonts/playfair-display-italic-latin.woff2", weight: "400 700", style: "italic" },
  ],
  display: "swap",
  fallback: ["Georgia", "serif"],
  adjustFontFallback: "Times New Roman",
});

const albertSans = localFont({
  variable: "--font-albert-sans",
  src: [{ path: "../fonts/albert-sans-latin.woff2", weight: "300 700", style: "normal" }],
  display: "swap",
  fallback: ["system-ui", "sans-serif"],
});

export const metadata: Metadata = {
  title: "The Raising Club — More than childcare",
  description:
    "Trusted care for families, real careers for caregivers, and reliable staffing and training for the programs that serve them—all inside one club.",
};

export default async function LocaleLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}>) {
  const { locale } = await params;
  if (!(routing.locales as readonly string[]).includes(locale)) {
    notFound();
  }

  const messages = await getMessages();

  // Resolve the logged-in user's role so the global sidebar can render on every
  // page (for parent/caregiver/organization). Guests get none. NOTE: a user who
  // just finished onboarding with email-confirmation ON is still is_anonymous
  // until they confirm — but they ARE a real, registered account (registered_at
  // set) and must get the app chrome, otherwise they land on the dashboard with
  // no sidebar and no way to navigate.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  let role: string | null = null;
  let unreadCount = 0;
  let onboardingIncomplete = false;
  let canAuthorCourses = false;
  if (user) {
    const { data } = await supabase
      .from("profiles")
      .select("role, registered_at, onboarding_completed_at, deactivated_at")
      .eq("id", user.id)
      .maybeSingle();
    // Deactivated accounts get no app chrome (guards send them to /deactivated).
    if (data && !data.deactivated_at && (!user.is_anonymous || data.registered_at)) {
      role = data.role ?? null;
      // Registered but hasn't finished onboarding → nudge them (register-first).
      onboardingIncomplete =
        !!role && role !== "admin" && !!data.registered_at && !data.onboarding_completed_at;
    }
    // Org owners/admins always get the Courses tab; if course creation isn't
    // enabled yet, the page explains it and lets them request access.
    if (role === "organization") {
      const { count: managedOrgs } = await supabase
        .from("organization_members")
        .select("org_id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .eq("status", "active")
        .in("member_role", ["owner", "admin"]);
      canAuthorCourses = (managedOrgs ?? 0) > 0;
    }
    // Unread badge for the sidebar bell (cheap count; RLS scopes it to this user).
    const { count } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .is("read_at", null);
    unreadCount = count ?? 0;
  }
  const cookieStore = await cookies();
  const expanded = cookieStore.get("trc_sidebar")?.value !== "collapsed";
  const showOnboardingBanner =
    onboardingIncomplete && cookieStore.get("trc_onboarding_banner")?.value !== "dismissed";

  return (
    <html
      lang={locale}
      className={`${dmSans.variable} ${playfair.variable} ${albertSans.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-cream text-ink">
        <NextIntlClientProvider messages={messages}>
          <GlobalErrorHandler />
          {isBetaLocked() && !role && <BetaBanner />}
          {showOnboardingBanner && <OnboardingBanner />}
          <ErrorBoundary>
            <AppFrame role={role} expanded={expanded} unreadCount={unreadCount} canAuthorCourses={canAuthorCourses}>
              {children}
            </AppFrame>
          </ErrorBoundary>
          {/* The feedback API requires a signed-in, non-anonymous user. */}
          {user && !user.is_anonymous && <FeedbackWidget />}
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
