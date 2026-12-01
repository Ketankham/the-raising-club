"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getMyOrgMembership, canManageOrg } from "@/lib/org-context";

type Result = { ok: true } | { ok: false; error: string };

async function myOrg() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, orgId: null as string | null };
  // Owners and org admins may edit the org profile; staff may not.
  const membership = await getMyOrgMembership(supabase);
  if (!membership || !canManageOrg(membership.memberRole)) return { supabase, orgId: null as string | null };
  return { supabase, orgId: membership.orgId };
}

const done = (): Result => {
  revalidatePath("/organization");
  return { ok: true };
};

export async function updateOrgAbout(about: string): Promise<Result> {
  const { supabase, orgId } = await myOrg();
  if (!orgId) return { ok: false, error: "No organization" };
  const { error } = await supabase.from("organizations").update({ about: about || null }).eq("id", orgId);
  return error ? { ok: false, error: error.message } : done();
}

export async function updateOrgProgram(input: {
  programTypes: string[];
  agesServed: string[];
  size: string | null;
  multiLocation: boolean;
}): Promise<Result> {
  const { supabase, orgId } = await myOrg();
  if (!orgId) return { ok: false, error: "No organization" };
  const { error } = await supabase
    .from("organizations")
    .update({
      program_types: input.programTypes,
      ages_served: input.agesServed,
      size: input.size,
      multi_location: input.multiLocation,
    })
    .eq("id", orgId);
  return error ? { ok: false, error: error.message } : done();
}

export async function toggleOrgPublish(isPublished: boolean): Promise<Result> {
  const { supabase, orgId } = await myOrg();
  if (!orgId) return { ok: false, error: "No organization" };
  const { error } = await supabase.from("organizations").update({ is_published: isPublished }).eq("id", orgId);
  return error ? { ok: false, error: error.message } : done();
}

/**
 * Brand shown on the org's public course pages: logo (uploaded to the
 * `org-branding` bucket, in this org's folder), tagline and website.
 * Owners/admins only (myOrg). The DB re-checks the same rules (0051).
 */
export async function updateOrgBranding(input: {
  logoUrl: string | null;
  tagline: string;
  websiteUrl: string;
}): Promise<Result> {
  const { supabase, orgId } = await myOrg();
  if (!orgId) return { ok: false, error: "Only your organization's owners and admins can change its brand." };

  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, "");
  const logoUrl = input.logoUrl?.trim() || null;
  if (logoUrl && (!base || !logoUrl.startsWith(`${base}/storage/v1/object/public/org-branding/${orgId}/`))) {
    return { ok: false, error: "Please upload the logo again." };
  }
  const tagline = input.tagline.trim().slice(0, 140) || null;
  let websiteUrl: string | null = input.websiteUrl.trim() || null;
  if (websiteUrl) {
    if (!/^https?:\/\//i.test(websiteUrl)) websiteUrl = `https://${websiteUrl}`;
    try {
      const u = new URL(websiteUrl);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
      websiteUrl = u.toString();
    } catch {
      return { ok: false, error: "That website address doesn't look right." };
    }
  }

  const { data, error } = await supabase
    .from("organizations")
    .update({ logo_url: logoUrl, tagline, website_url: websiteUrl })
    .eq("id", orgId)
    .select("id")
    .maybeSingle();
  if (error || !data) return { ok: false, error: "Could not save your brand. Please try again." };
  revalidatePath("/dashboard/settings");
  revalidatePath("/courses");
  return done();
}
