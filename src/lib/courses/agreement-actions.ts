"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { emitNotification } from "@/lib/notifications/emit";

type Result = { ok: true } | { ok: false; error: string };

/** Client IP for the acceptance record. Prefer x-real-ip (set by Vercel's
 *  edge, not the client); fall back to the first x-forwarded-for hop. */
function clientIp(h: Headers): string | null {
  const real = h.get("x-real-ip")?.trim();
  if (real) return real.slice(0, 64);
  const fwd = h.get("x-forwarded-for");
  return fwd ? fwd.split(",")[0].trim().slice(0, 64) || null : null;
}

/**
 * The org OWNER accepts the current Course Partner Agreement. The client sends
 * the version and commission it displayed; if either changed meanwhile the
 * owner must review again. Evidence (who, when, version + text hash,
 * commission, IP, user agent) is written server-side with the service role, so
 * it can't be forged from the browser.
 */
export async function acceptPartnerAgreement(input: {
  orgId: string;
  version: string;
  commissionPct: number;
}): Promise<Result> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || user.is_anonymous) return { ok: false, error: "Please sign in." };

  const { data: membership } = await supabase
    .from("organization_members")
    .select("member_role")
    .eq("org_id", input.orgId)
    .eq("user_id", user.id)
    .eq("status", "active")
    .maybeSingle();
  if (membership?.member_role !== "owner") {
    return { ok: false, error: "Only your organization's owner can accept the agreement." };
  }

  const admin = createAdminClient();
  if (!admin) return { ok: false, error: "Not available right now. Please try again later." };

  const [{ data: current }, { data: org }, { data: profile }] = await Promise.all([
    admin.from("partner_agreement_versions").select("version, body_sha256").eq("is_current", true).maybeSingle(),
    admin.from("organizations").select("course_commission_pct, can_author_courses").eq("id", input.orgId).maybeSingle(),
    admin.from("profiles").select("first_name, last_name, preferred_name, email").eq("id", user.id).maybeSingle(),
  ]);
  if (!current || !org?.can_author_courses) return { ok: false, error: "Course authoring isn't enabled for your organization." };
  if (current.version !== input.version || Number(org.course_commission_pct) !== Number(input.commissionPct)) {
    return { ok: false, error: "The terms were just updated. Please review them again." };
  }

  const h = await headers();
  const name =
    [profile?.first_name, profile?.last_name].filter(Boolean).join(" ").trim() || profile?.preferred_name || null;
  const { error } = await admin.from("org_agreement_acceptances").insert({
    org_id: input.orgId,
    version: current.version,
    body_sha256: current.body_sha256,
    commission_pct: org.course_commission_pct,
    accepted_by: user.id,
    accepted_by_name: name,
    accepted_by_email: profile?.email ?? user.email ?? null,
    ip_address: clientIp(h),
    user_agent: h.get("user-agent")?.slice(0, 400) ?? null,
  });
  if (error) return { ok: false, error: "Could not record your acceptance. Please try again." };

  revalidatePath("/manage/courses");
  return { ok: true };
}

/** Platform admin changes an org's platform fee. The owner must re-accept
 *  before the org can price or sell at the new rate (enforced in the DB). */
export async function setOrgCommission(orgId: string, pct: number): Promise<Result> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Please sign in." };
  const { data: me } = await supabase.from("profiles").select("role, deactivated_at").eq("id", user.id).maybeSingle();
  if (me?.role !== "admin" || me.deactivated_at) return { ok: false, error: "Forbidden" };

  const rounded = Math.round(pct * 100) / 100;
  if (!Number.isFinite(rounded) || rounded < 0 || rounded > 100) {
    return { ok: false, error: "Enter a percentage between 0 and 100." };
  }
  const { data: org, error } = await supabase
    .from("organizations")
    .update({ course_commission_pct: rounded })
    .eq("id", orgId)
    .select("name, owner_user_id")
    .maybeSingle();
  if (error || !org) return { ok: false, error: "Could not update the commission." };

  await emitNotification({
    typeKey: "course.agreement_required",
    userId: org.owner_user_id,
    vars: { org_name: org.name, commission_pct: String(rounded) },
    link: "/manage/courses",
  });
  revalidatePath("/admin");
  revalidatePath("/admin/courses/revenue");
  return { ok: true };
}
