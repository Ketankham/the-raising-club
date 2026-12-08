import { redirect as nextRedirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { createClient } from "@/lib/supabase/server";
import { routing } from "@/i18n/routing";

/** redirect() that keeps the current locale (default locale is unprefixed). */
export async function redirect(path: string): Promise<never> {
  let prefix = "";
  try {
    const locale = await getLocale();
    if (locale && locale !== routing.defaultLocale) prefix = `/${locale}`;
  } catch {
    // Outside a request with locale context — fall back to unprefixed.
  }
  return nextRedirect(`${prefix}${path}`);
}

/** Require a signed-in user with a profile (no onboarding check). */
export async function requireUserProfile() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return redirect("/sign-in");

  const { data: profile } = await supabase
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();
  if (!profile) return redirect("/sign-in");
  if (profile.deactivated_at) return redirect("/deactivated");

  return { supabase, user, profile };
}

/** Require a fully-onboarded user (admins are exempt — they never onboard). */
export async function requireOnboardedProfile() {
  const ctx = await requireUserProfile();
  if (ctx.profile.role !== "admin" && !ctx.profile.onboarding_completed_at) {
    return redirect("/onboarding/resume");
  }
  return ctx;
}

/**
 * Marketplace gate ("register first, onboard later"): courses/events are open to
 * everyone, but marketplace features (Find Caregivers / Connect / Jobs / Chat and
 * the caregiver/job dashboard tools) require a completed onboarding. Instead of
 * dumping the user straight into the flow, send them to the `/complete-onboarding`
 * popup which explains why and offers the CTA. Admins are exempt.
 */
export async function requireOnboardedForMarketplace() {
  const ctx = await requireUserProfile();
  if (ctx.profile.role !== "admin" && !ctx.profile.onboarding_completed_at) {
    return redirect("/complete-onboarding");
  }
  return ctx;
}

/** Require an admin. */
export async function requireAdmin() {
  const ctx = await requireUserProfile();
  if (ctx.profile.role !== "admin") return redirect("/dashboard");
  return ctx;
}

/**
 * Require someone who can manage events: a platform admin, or an owner/admin of
 * at least one organization. Returns the manageable org ids (empty for admins,
 * who can manage everything).
 */
export async function requireEventManager() {
  const ctx = await requireUserProfile();
  if (ctx.profile.role === "admin") {
    return { ...ctx, isAdmin: true as const, orgIds: [] as string[] };
  }
  const { data } = await ctx.supabase
    .from("organization_members")
    .select("org_id")
    .eq("user_id", ctx.user.id)
    .in("member_role", ["owner", "admin"])
    .eq("status", "active");
  const orgIds = (data ?? []).map((r: { org_id: string }) => r.org_id);
  if (orgIds.length === 0) return redirect("/dashboard");
  return { ...ctx, isAdmin: false as const, orgIds };
}

/**
 * Org course authoring (/manage/courses): an owner/admin of an organization a
 * platform admin enabled for course authoring. Platform admins are sent to the
 * admin course console. Returns the orgs the user may author for.
 */
export async function requireOrgCourseAuthor() {
  const ctx = await requireUserProfile();
  if (ctx.profile.role === "admin") return redirect("/admin/courses");
  const { data } = await ctx.supabase
    .from("organization_members")
    .select("org_id, organizations!inner ( id, name, can_author_courses )")
    .eq("user_id", ctx.user.id)
    .eq("status", "active")
    .in("member_role", ["owner", "admin"])
    .eq("organizations.can_author_courses", true);
  const orgs = (data ?? []).map((r: { organizations: unknown }) => {
    const o = (Array.isArray(r.organizations) ? r.organizations[0] : r.organizations) as { id: string; name: string };
    return { id: o.id, name: o.name };
  });
  if (orgs.length === 0) return redirect("/manage/courses");
  return { ...ctx, orgs };
}

/**
 * Courses tab landing (/manage/courses): any owner/admin of an organization.
 * Returns every org they manage with whether course creation is enabled, so
 * the page can show the course list or a "request access" state.
 */
export async function requireOrgManagerForCourses() {
  const ctx = await requireUserProfile();
  if (ctx.profile.role === "admin") return redirect("/admin/courses");
  const { data: memberships } = await ctx.supabase
    .from("organization_members")
    .select("org_id, organizations!inner ( id, name )")
    .eq("user_id", ctx.user.id)
    .eq("status", "active")
    .in("member_role", ["owner", "admin"]);
  const orgs = (memberships ?? []).map((r: { organizations: unknown }) => {
    const o = (Array.isArray(r.organizations) ? r.organizations[0] : r.organizations) as { id: string; name: string };
    return { id: o.id, name: o.name };
  });
  if (orgs.length === 0) return redirect("/dashboard");

  // Separate read: if the course-authoring migrations aren't applied yet this
  // simply comes back empty and every org shows the "request access" state.
  const { data: flags } = await ctx.supabase
    .from("organizations")
    .select("id, can_author_courses, course_author_requested_at")
    .in("id", orgs.map((o) => o.id));
  const byId = new Map(
    ((flags ?? []) as { id: string; can_author_courses: boolean | null; course_author_requested_at: string | null }[]).map((f) => [f.id, f]),
  );
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const all = orgs.map((o) => {
    const requestedAt = byId.get(o.id)?.course_author_requested_at ?? null;
    return {
      ...o,
      canAuthor: !!byId.get(o.id)?.can_author_courses,
      /** Asked for access within the last day (the request button is rate-limited). */
      requestedRecently: !!requestedAt && +new Date(requestedAt) > dayAgo,
    };
  });
  return { ...ctx, allOrgs: all, orgs: all.filter((o) => o.canAuthor).map(({ id, name }) => ({ id, name })) };
}
