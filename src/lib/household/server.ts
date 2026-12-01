import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Find the caller's active household, creating one (with them as owner) if none
 * exists. Works with either the user's server client (RLS lets an owner create
 * their own household + self membership) or the service-role / admin client
 * (is_admin / service_role bypass). Returns the household id or null on failure.
 */
export async function ensureHousehold(
  client: SupabaseClient,
  userId: string,
  name: string | null,
): Promise<string | null> {
  const { data: existing } = await client
    .from("household_members")
    .select("household_id")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("joined_at")
    .limit(1)
    .maybeSingle();
  if (existing) return existing.household_id as string;

  const { data: hh, error } = await client
    .from("households")
    .insert({ owner_user_id: userId, name })
    .select("id")
    .single();
  if (error || !hh) return null;

  await client
    .from("household_members")
    .insert({ household_id: hh.id, user_id: userId, member_role: "owner", status: "active" });
  return hh.id as string;
}

/** The caller's active household id, if any (no creation). */
export async function findHousehold(client: SupabaseClient, userId: string): Promise<string | null> {
  const { data } = await client
    .from("household_members")
    .select("household_id")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("joined_at")
    .limit(1)
    .maybeSingle();
  return (data?.household_id as string) ?? null;
}

/**
 * Look up a still-usable household invitation by its token (the token itself is
 * the secret). Service-role read: invitation rows are owner-only under RLS and
 * the visitor may not have an account yet. Returns null when the token is
 * malformed, unknown, not pending, or expired.
 */
export async function findPendingHouseholdInvite(
  token: string,
): Promise<{ id: string; householdId: string; email: string } | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return null;
  const admin = createAdminClient();
  if (!admin) return null;
  const { data } = await admin
    .from("household_invitations")
    .select("id, household_id, email, status, expires_at")
    .eq("token", token)
    .maybeSingle();
  if (!data || data.status !== "pending") return null;
  if (data.expires_at && new Date(data.expires_at as string).getTime() <= Date.now()) return null;
  return { id: data.id as string, householdId: data.household_id as string, email: data.email as string };
}
