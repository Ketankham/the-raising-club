import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

export interface AdminUserRow {
  id: string;
  email: string | null;
  role: string | null;
  name: string;
  onboardingCompleted: boolean;
  onboardingStatus: string | null;
  emailConfirmed: boolean;
  registeredAt: string | null;
  createdAt: string;
  deactivated: boolean;
  riskScore: number | null;
  riskFlagged: boolean;
}

export interface AdminInvitation {
  id: string;
  email: string;
  role: string;
  status: string;
  token: string;
  createdAt: string;
  expiresAt: string;
}

/** All platform users (admin RLS allows reading every profile). */
export async function listUsers(): Promise<AdminUserRow[]> {
  const supabase = await createClient();
  const [{ data: profiles }, { data: progress }] = await Promise.all([
    supabase.from("profiles").select("*").order("created_at", { ascending: false }),
    supabase.from("onboarding_progress").select("user_id, status"),
  ]);

  const statusByUser = new Map((progress ?? []).map((p) => [p.user_id, p.status]));

  return (profiles ?? []).map((p) => ({
    id: p.id,
    email: p.email,
    role: p.role,
    name: p.preferred_name || [p.first_name, p.last_name].filter(Boolean).join(" ") || "—",
    onboardingCompleted: !!p.onboarding_completed_at,
    onboardingStatus: statusByUser.get(p.id) ?? null,
    emailConfirmed: !!p.email_confirmed_at,
    registeredAt: p.registered_at,
    createdAt: p.created_at,
    deactivated: !!p.deactivated_at,
    riskScore: p.risk_score ?? null,
    riskFlagged: !!p.risk_flagged,
  }));
}

export async function listInvitations(): Promise<AdminInvitation[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("user_invitations")
    .select("*")
    .order("created_at", { ascending: false });
  return (data ?? []).map((i) => ({
    id: i.id,
    email: i.email,
    role: i.role,
    status: i.status,
    token: i.token,
    createdAt: i.created_at,
    expiresAt: i.expires_at,
  }));
}

export interface AdminVerificationRow {
  verificationId: string;
  userId: string;
  name: string;
  email: string | null;
  type: string;
  status: string;
  provider: string | null;
  reference: string | null;
  adminReviewRequired: boolean;
  reviewedAt: string | null;
  redFlag: boolean;
  redFlagType: string | null;
  reportUrl: string | null;
  metadata: Record<string, unknown> | null;
  updatedAt: string;
  isPublished: boolean;
  isDeactivated: boolean;
}

/** All caregiver verifications — used by the admin Verifications panel.
 *  Uses service-role client so RLS is bypassed (this is an admin-only server
 *  function; the page guard already calls requireAdmin()). */
export async function listVerifications(): Promise<AdminVerificationRow[]> {
  const supabase = createAdminClient()!;
  // Join path: verifications → profiles (direct FK) → caregiver_profiles (nested).
  // Using caregiver_profiles!inner directly from verifications fails because there
  // is no direct FK between those two tables — only via profiles.
  // Use explicit FK name because verifications has two FKs to profiles:
  //   verifications_user_id_fkey  (the one we want — the caregiver)
  //   verifications_reviewed_by_fkey (admin who reviewed — added in 0043)
  // PostgREST PGRST201 without the hint.
  const { data, error } = await supabase
    .from("verifications")
    .select("id, user_id, type, status, provider, reference, admin_review_required, reviewed_at, metadata, updated_at, profiles!verifications_user_id_fkey!inner(first_name, last_name, preferred_name, email, deactivated_at, caregiver_profiles(is_published))")
    .order("updated_at", { ascending: false });
  if (error) console.error("[admin] listVerifications error:", error.code, error.message);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((v: any) => {
    const meta = v.metadata ?? {};
    const p = v.profiles ?? {};
    const c = Array.isArray(p.caregiver_profiles) ? (p.caregiver_profiles[0] ?? {}) : (p.caregiver_profiles ?? {});
    return {
      verificationId: v.id,
      userId: v.user_id,
      name: p.preferred_name || [p.first_name, p.last_name].filter(Boolean).join(" ") || "—",
      email: p.email ?? null,
      type: v.type,
      status: v.status,
      provider: v.provider ?? null,
      reference: v.reference ?? null,
      adminReviewRequired: !!v.admin_review_required,
      reviewedAt: v.reviewed_at ?? null,
      redFlag: !!meta.redFlag,
      redFlagType: meta.redFlagType ?? null,
      reportUrl: (meta.reportUrl as string | undefined) ?? null,
      metadata: Object.keys(meta).length ? meta : null,
      updatedAt: v.updated_at,
      isPublished: !!c.is_published,
      isDeactivated: !!p.deactivated_at,
    };
  });
}

export interface AdminUserDetail {
  id: string;
  role: string | null;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  email: string | null;
  phone: string | null;
  zip: string | null;
  registeredAt: string | null;
  createdAt: string;
  emailConfirmed: boolean;
  onboardingCompleted: boolean;
  deactivated: boolean;
  planKey: string | null;
  planInterval: "monthly" | "annual";
  parent: { childTerm: string | null; intents: string[] } | null;
  organization: {
    id: string;
    name: string;
    about: string | null;
    canAuthorCourses: boolean;
    commissionPct: number;
    agreementAccepted: boolean;
    latestAcceptance: {
      version: string;
      commissionPct: number;
      acceptedAt: string;
      acceptedByName: string | null;
      acceptedByEmail: string | null;
      ipAddress: string | null;
    } | null;
  } | null;
}

/**
 * Full detail for a single user, for the admin user-detail page. Admin RLS
 * (`profiles_admin_all`, and the per-table admin select policies) lets an admin
 * read any profile and role record, so no SECURITY DEFINER RPC is needed.
 */
export async function getAdminUserDetail(userId: string): Promise<AdminUserDetail | null> {
  const supabase = await createClient();
  const { data: p } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
  if (!p) return null;

  let parent: AdminUserDetail["parent"] = null;
  let organization: AdminUserDetail["organization"] = null;

  if (p.role === "parent") {
    const { data } = await supabase
      .from("parent_profiles")
      .select("child_term, intents")
      .eq("user_id", userId)
      .maybeSingle();
    parent = { childTerm: data?.child_term ?? null, intents: data?.intents ?? [] };
  } else if (p.role === "organization") {
    const { data } = await supabase
      .from("organizations")
      .select("id, name, about, can_author_courses, course_commission_pct")
      .eq("owner_user_id", userId)
      .maybeSingle();
    if (data) {
      const [{ data: ok }, { data: acc }] = await Promise.all([
        supabase.rpc("org_has_current_agreement", { target_org: data.id }),
        supabase
          .from("org_agreement_acceptances")
          .select("version, commission_pct, accepted_at, accepted_by_name, accepted_by_email, ip_address")
          .eq("org_id", data.id)
          .order("accepted_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      organization = {
        id: data.id,
        name: data.name,
        about: data.about,
        canAuthorCourses: !!data.can_author_courses,
        commissionPct: Number(data.course_commission_pct ?? 20),
        agreementAccepted: ok === true,
        latestAcceptance: acc
          ? {
              version: acc.version,
              commissionPct: Number(acc.commission_pct),
              acceptedAt: acc.accepted_at,
              acceptedByName: acc.accepted_by_name ?? null,
              acceptedByEmail: acc.accepted_by_email ?? null,
              ipAddress: acc.ip_address ?? null,
            }
          : null,
      };
    }
  }

  return {
    id: p.id,
    role: p.role,
    firstName: p.first_name,
    lastName: p.last_name,
    preferredName: p.preferred_name,
    email: p.email,
    phone: p.phone,
    zip: p.zip_code,
    registeredAt: p.registered_at,
    createdAt: p.created_at,
    emailConfirmed: !!p.email_confirmed_at,
    onboardingCompleted: !!p.onboarding_completed_at,
    deactivated: !!p.deactivated_at,
    planKey: p.plan_key ?? null,
    planInterval: (p.plan_interval as "monthly" | "annual") ?? "monthly",
    parent,
    organization,
  };
}

export function summarize(users: AdminUserRow[]) {
  const byRole: Record<string, number> = {};
  let active = 0;
  let onboarded = 0;
  for (const u of users) {
    byRole[u.role ?? "unset"] = (byRole[u.role ?? "unset"] ?? 0) + 1;
    if (!u.deactivated) active++;
    if (u.onboardingCompleted) onboarded++;
  }
  return { total: users.length, active, onboarded, byRole };
}
