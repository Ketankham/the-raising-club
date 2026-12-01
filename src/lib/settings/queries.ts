import { requireUserProfile } from "@/lib/guards";
import { getMyOrgMembership } from "@/lib/org-context";

export type SettingsRole = "parent" | "caregiver" | "organization";

export interface SettingsData {
  role: SettingsRole;
  // Shared identity (profiles)
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  email: string | null;
  phone: string | null;
  zip: string | null;
  registeredAt: string | null;
  // Membership
  planKey: string | null;
  planInterval: "monthly" | "annual";
  // Role extras
  parent: { childTerm: string | null; intents: string[] } | null;
  organization: {
    id: string;
    name: string;
    about: string | null;
    logoUrl: string | null;
    tagline: string | null;
    websiteUrl: string | null;
    slug: string | null;
    /** Owner/admin of the org (may edit its brand). */
    canManage: boolean;
  } | null;
}

/** Account-level settings for the current signed-in user (any non-admin role). */
export async function getSettingsData(): Promise<SettingsData> {
  const { supabase, user, profile } = await requireUserProfile();
  const role = profile.role as SettingsRole;

  let parent: SettingsData["parent"] = null;
  let organization: SettingsData["organization"] = null;

  if (role === "parent") {
    const { data } = await supabase
      .from("parent_profiles")
      .select("child_term, intents")
      .eq("user_id", user.id)
      .maybeSingle();
    parent = { childTerm: data?.child_term ?? null, intents: data?.intents ?? [] };
  } else if (role === "organization") {
    // Via active membership (covers org admins who aren't the owner).
    const membership = await getMyOrgMembership(supabase);
    const { data } = membership
      ? await supabase
          .from("organizations")
          .select("id, name, about, logo_url, tagline, website_url, slug")
          .eq("id", membership.orgId)
          .maybeSingle()
      : { data: null };
    organization = data
      ? {
          id: data.id,
          name: data.name,
          about: data.about,
          logoUrl: data.logo_url ?? null,
          tagline: data.tagline ?? null,
          websiteUrl: data.website_url ?? null,
          slug: data.slug ?? null,
          canManage: membership?.memberRole === "owner" || membership?.memberRole === "admin",
        }
      : null;
  }

  return {
    role,
    firstName: profile.first_name,
    lastName: profile.last_name,
    preferredName: profile.preferred_name,
    email: profile.email,
    phone: profile.phone,
    zip: profile.zip_code,
    registeredAt: profile.registered_at,
    planKey: profile.plan_key ?? null,
    planInterval: (profile.plan_interval as "monthly" | "annual") ?? "monthly",
    parent,
    organization,
  };
}
