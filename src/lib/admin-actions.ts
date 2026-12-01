"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { setAuthBan } from "@/lib/supabase/auth-ban";
import { plansForRole } from "@/lib/plans/queries";

type Result<T = unknown> = { ok: true; data?: T } | { ok: false; error: string };

/** Resolve the current user and confirm they are an admin. */
async function asAdmin() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, adminId: null as string | null, isAdmin: false };
  const { data: me } = await supabase
    .from("profiles")
    .select("role, deactivated_at")
    .eq("id", user.id)
    .maybeSingle();
  return { supabase, adminId: user.id, isAdmin: me?.role === "admin" && !me?.deactivated_at };
}

export async function deactivateUser(userId: string): Promise<Result> {
  const { supabase, adminId, isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };
  if (userId === adminId) return { ok: false, error: "You can't deactivate your own account." };
  const { data, error } = await supabase
    .from("profiles")
    .update({ deactivated_at: new Date().toISOString() })
    .eq("id", userId)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: "User not found." };

  // Also ban at the auth layer so existing sessions stop working (the
  // deactivated_at flag alone is only checked by page guards).
  const admin = createAdminClient();
  if (!admin) return { ok: false, error: "Deactivated, but sign-in could not be blocked (service key missing)." };
  const ban = await setAuthBan(admin, userId, true);
  if (!ban.ok) return { ok: false, error: "Deactivated, but sign-in could not be blocked. Please retry." };

  revalidatePath("/admin");
  return { ok: true };
}

export async function reactivateUser(userId: string): Promise<Result> {
  const { supabase, isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };
  const { data, error } = await supabase
    .from("profiles")
    .update({ deactivated_at: null })
    .eq("id", userId)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: "User not found." };

  const admin = createAdminClient();
  if (!admin) return { ok: false, error: "Reactivated, but sign-in could not be restored (service key missing)." };
  const unban = await setAuthBan(admin, userId, false);
  if (!unban.ok) return { ok: false, error: "Reactivated, but sign-in could not be restored. Please retry." };

  revalidatePath("/admin");
  return { ok: true };
}

/** Admin edit of a user's name + contact fields (admin RLS allows the update). */
export async function adminUpdatePersonalDetails(
  userId: string,
  input: { firstName: string; lastName: string; preferredName: string; phone: string; zip: string },
): Promise<Result> {
  const { supabase, isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };
  const { data, error } = await supabase
    .from("profiles")
    .update({
      first_name: input.firstName.trim() || null,
      last_name: input.lastName.trim() || null,
      preferred_name: input.preferredName.trim() || null,
      phone: input.phone.trim() || null,
      zip_code: input.zip.trim() || null,
    })
    .eq("id", userId)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: "User not found." };
  revalidatePath(`/admin/users/${userId}`);
  revalidatePath("/admin");
  return { ok: true };
}

/** Admin edit of a user's membership plan. Plan key validated against the target's role. */
export async function adminUpdatePlan(
  userId: string,
  planKey: string,
  interval: "monthly" | "annual",
): Promise<Result> {
  const { supabase, isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };

  const { data: target } = await supabase.from("profiles").select("role").eq("id", userId).maybeSingle();
  if (!target) return { ok: false, error: "User not found" };

  const plan = (await plansForRole(target.role)).find((p) => p.key === planKey);
  if (!plan) return { ok: false, error: "That plan isn't available for this user's role" };
  if (interval !== "monthly" && interval !== "annual") return { ok: false, error: "Invalid billing interval" };

  const planValue = plan.price === "free" ? null : plan.key;
  const { data: updated, error } = await supabase
    .from("profiles")
    .update({ plan_key: planValue, plan_interval: interval, plan_selected_at: new Date().toISOString() })
    .eq("id", userId)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!updated?.length) return { ok: false, error: "User not found." };
  revalidatePath(`/admin/users/${userId}`);
  revalidatePath("/admin");
  return { ok: true };
}

export async function revokeInvitation(id: string): Promise<Result> {
  const { supabase, isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };
  const { data, error } = await supabase
    .from("user_invitations")
    .update({ status: "revoked" })
    .eq("id", id)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: "Invitation not found." };
  revalidatePath("/admin");
  return { ok: true };
}

export async function inviteUser(input: { email: string; role: string }): Promise<Result<{ link: string; emailed: boolean }>> {
  const { supabase, adminId, isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: "Enter a valid email address." };

  const { data, error } = await supabase
    .from("user_invitations")
    .insert({ email, role: input.role, invited_by: adminId })
    .select("token")
    .single();
  if (error) return { ok: false, error: error.message };

  const base = process.env.NEXT_PUBLIC_SITE_URL ?? "";
  const link = `${base}/onboarding?invite=${data.token}`;

  // Real email delivery requires the Supabase service role + SMTP. If the
  // service role key is present, send a proper invite; otherwise return the
  // shareable link for the admin to send manually.
  let emailed = false;
  const admin = createAdminClient();
  if (admin) {
    try {
      const { error: inviteErr } = await admin.auth.admin.inviteUserByEmail(email, {
        redirectTo: `${base}/auth/confirm`,
        data: { invited_role: input.role },
      });
      emailed = !inviteErr;
    } catch {
      emailed = false;
    }
  }

  revalidatePath("/admin");
  return { ok: true, data: { link, emailed } };
}

/** Send a password-reset email to a user (admin only). Falls back to a reset
 *  link that the admin can copy and share if email isn't configured. */
export async function adminSendPasswordReset(
  email: string,
): Promise<{ ok: true; emailed: boolean; link?: string } | { ok: false; error: string }> {
  const { isAdmin } = await asAdmin();
  if (!isAdmin) return { ok: false, error: "Admins only" };

  const base = process.env.NEXT_PUBLIC_SITE_URL ?? "https://theraisingclub.com";
  const admin = createAdminClient();

  if (admin) {
    try {
      const { data, error } = await admin.auth.admin.generateLink({
        type: "recovery",
        email,
        options: { redirectTo: `${base}/auth/reset-password` },
      });
      if (!error && data?.properties?.action_link) {
        return { ok: true, emailed: false, link: data.properties.action_link };
      }
    } catch {}
  }

  // Fallback: trigger standard reset email (works if SMTP is configured)
  const { supabase } = await asAdmin();
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${base}/auth/reset-password`,
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true, emailed: true };
}
