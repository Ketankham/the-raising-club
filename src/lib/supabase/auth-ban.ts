import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Ban / unban a user at the Supabase Auth layer (service-role client required).
 *
 * `profiles.deactivated_at` is only enforced by app guards; a deactivated user's
 * existing session would otherwise keep working against PostgREST and in every
 * server action that only calls getUser(). A ban blocks new sign-ins AND
 * refresh-token use, so live sessions die when their access token expires.
 * (Admin-side signOut needs the user's own JWT, so the ban is the lever.)
 *
 * Deliberately not in a "use server" file — exports there are public endpoints.
 */
const FOREVER = "876000h"; // ~100 years

export async function setAuthBan(
  admin: SupabaseClient,
  userId: string,
  banned: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { error } = await admin.auth.admin.updateUserById(userId, {
    ban_duration: banned ? FOREVER : "none",
  });
  if (error) {
    console.error(`[auth-ban] ${banned ? "ban" : "unban"} failed for ${userId}:`, error.message);
    return { ok: false, error: error.message };
  }
  return { ok: true };
}
