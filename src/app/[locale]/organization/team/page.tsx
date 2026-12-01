import { redirect } from "next/navigation";
import { requireUserProfile } from "@/lib/guards";
import { getTeamData } from "@/lib/org-team";
import { getMyOrgMembership, canManageOrg } from "@/lib/org-context";
import { DashboardShell } from "@/components/dashboard/dashboard-shell";
import { TeamManager } from "@/components/organization/team-manager";

export default async function TeamPage() {
  const { supabase, user, profile } = await requireUserProfile();
  // Team management is for org owners/admins (by membership, not account role).
  const membership = await getMyOrgMembership(supabase);
  if (!membership) redirect("/dashboard");
  if (!canManageOrg(membership.memberRole)) redirect("/organization");

  const team = await getTeamData(user.id);
  if (!team) redirect("/dashboard");

  const name = profile.preferred_name || profile.first_name || "there";
  const initials = ((profile.preferred_name || profile.first_name || "?")[0] + (profile.last_name?.[0] ?? "")).toUpperCase();

  return (
    <DashboardShell role="organization" name={name} email={profile.email} initials={initials}>
      <TeamManager team={team} />
    </DashboardShell>
  );
}
