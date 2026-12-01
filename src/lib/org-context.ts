import type { SupabaseClient } from "@supabase/supabase-js";

export type OrgMemberRole = "owner" | "admin" | "staff";

const RANK: Record<OrgMemberRole, number> = { owner: 0, admin: 1, staff: 2 };

/**
 * The organization the signed-in user belongs to, resolved through an ACTIVE
 * `organization_members` row (not `organizations.owner_user_id`), so invited
 * staff/admins see their org too. When a user is in several orgs, the one where
 * they hold the strongest role wins (owner > admin > staff), then the oldest.
 */
export async function getMyOrgMembership(
  supabase: SupabaseClient,
): Promise<{ orgId: string; memberRole: OrgMemberRole } | null> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data } = await supabase
    .from("organization_members")
    .select("org_id, member_role, created_at")
    .eq("user_id", user.id)
    .eq("status", "active")
    .order("created_at", { ascending: true });

  const rows = (data ?? []) as { org_id: string; member_role: OrgMemberRole }[];
  if (rows.length === 0) return null;
  rows.sort((a, b) => RANK[a.member_role] - RANK[b.member_role]);
  return { orgId: rows[0].org_id, memberRole: rows[0].member_role };
}

/** True when the role can manage the org (profile, team, events, courses). */
export function canManageOrg(role: OrgMemberRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}
