import "server-only";
import { createClient } from "@/lib/supabase/server";

export interface PartnerAgreement {
  version: string;
  title: string;
  body: string;
  sha256: string;
}

export interface AgreementAcceptance {
  version: string;
  commissionPct: number;
  acceptedAt: string;
  acceptedByName: string | null;
  acceptedByEmail: string | null;
  ipAddress: string | null;
}

export interface AgreementStatus {
  agreement: PartnerAgreement | null;
  commissionPct: number;
  /** Accepted the CURRENT version at the CURRENT commission. */
  accepted: boolean;
  /** Most recent acceptance (any version/rate), for display. */
  latest: AgreementAcceptance | null;
  /** The caller is the org's owner (only owners can accept). */
  isOwner: boolean;
  ownerName: string | null;
}

/** Agreement + acceptance state for one org (RLS: its owners/admins, or platform admins). */
export async function getAgreementStatus(orgId: string): Promise<AgreementStatus> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const [{ data: v }, { data: org }, { data: acc }, { data: ok }, { data: me }] = await Promise.all([
    supabase.from("partner_agreement_versions").select("version, title, body, body_sha256").eq("is_current", true).maybeSingle(),
    supabase.from("organizations").select("course_commission_pct, owner_user_id").eq("id", orgId).maybeSingle(),
    supabase
      .from("org_agreement_acceptances")
      .select("version, commission_pct, accepted_at, accepted_by_name, accepted_by_email, ip_address")
      .eq("org_id", orgId)
      .order("accepted_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase.rpc("org_has_current_agreement", { target_org: orgId }),
    user
      ? supabase
          .from("organization_members")
          .select("member_role")
          .eq("org_id", orgId)
          .eq("user_id", user.id)
          .eq("status", "active")
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  return {
    agreement: v ? { version: v.version, title: v.title, body: v.body, sha256: v.body_sha256 } : null,
    commissionPct: org?.course_commission_pct != null ? Number(org.course_commission_pct) : 20,
    accepted: ok === true,
    latest: acc
      ? {
          version: acc.version,
          commissionPct: Number(acc.commission_pct),
          acceptedAt: acc.accepted_at,
          acceptedByName: acc.accepted_by_name ?? null,
          acceptedByEmail: acc.accepted_by_email ?? null,
          ipAddress: acc.ip_address ?? null,
        }
      : null,
    isOwner: (me as { member_role?: string } | null)?.member_role === "owner",
    ownerName: null,
  };
}
