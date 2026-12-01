"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { isBetaLocked } from "@/lib/beta";
import { ensureHousehold, findHousehold, findPendingHouseholdInvite } from "./server";

type Result<T = unknown> = { ok: true; data?: T } | { ok: false; error: string };

async function me() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

/** Create the caller's household if they don't have one yet (idempotent). */
export async function ensureMyHousehold(name?: string): Promise<Result<{ householdId: string }>> {
  const { supabase, user } = await me();
  if (!user) return { ok: false, error: "Not signed in" };
  const id = await ensureHousehold(supabase, user.id, name?.trim() || null);
  if (!id) return { ok: false, error: "Could not create your Raising Club." };
  revalidatePath("/dashboard/family");
  return { ok: true, data: { householdId: id } };
}

/** Rename the household (owner only — enforced by RLS). */
export async function renameHousehold(name: string): Promise<Result> {
  const { supabase, user } = await me();
  if (!user) return { ok: false, error: "Not signed in" };
  const id = await findHousehold(supabase, user.id);
  if (!id) return { ok: false, error: "No household yet." };
  const { error } = await supabase.from("households").update({ name: name.trim() || null }).eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/dashboard/family");
  return { ok: true };
}

/**
 * Invite a family member by email. Enforces the plan's adult-seat limit before
 * creating the invitation. Returns a copy-link (SMTP isn't configured).
 */
export async function inviteFamilyMember(input: { email: string; relationLabel?: string }): Promise<Result<{ link: string }>> {
  const { supabase, user } = await me();
  if (!user) return { ok: false, error: "Not signed in" };

  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: "Enter a valid email address." };

  const householdId = await ensureHousehold(supabase, user.id, null);
  if (!householdId) return { ok: false, error: "Could not resolve your Raising Club." };

  // Seat check (limit comes from the household's active plan; default 1).
  const { data: usage } = await supabase.rpc("household_seat_usage", { target: householdId });
  const available = (usage as { available?: number } | null)?.available ?? 0;
  if (available <= 0) {
    return { ok: false, error: "All your member seats are in use. Upgrade your family plan to invite more adults." };
  }

  const { data, error } = await supabase
    .from("household_invitations")
    .insert({ household_id: householdId, email, relation_label: input.relationLabel?.trim() || null, invited_by: user.id })
    .select("token")
    .single();
  if (error) return { ok: false, error: error.message };

  const base = process.env.NEXT_PUBLIC_SITE_URL ?? "";
  revalidatePath("/dashboard/family");
  return { ok: true, data: { link: `${base}/invite/household/${data.token}` } };
}

export async function revokeFamilyInvite(id: string): Promise<Result> {
  const { supabase, user } = await me();
  if (!user) return { ok: false, error: "Not signed in" };
  const { data, error } = await supabase
    .from("household_invitations")
    .update({ status: "revoked" })
    .eq("id", id)
    .select("id");
  if (error) return { ok: false, error: error.message };
  // RLS silently filters rows the caller doesn't own — that's not a success.
  if (!data?.length) return { ok: false, error: "Invitation not found." };
  revalidatePath("/dashboard/family");
  return { ok: true };
}

/** Owner removes a member; recompute so the removed member loses inherited access. */
export async function removeFamilyMember(memberUserId: string): Promise<Result> {
  const { supabase, user } = await me();
  if (!user) return { ok: false, error: "Not signed in" };
  const householdId = await findHousehold(supabase, user.id);
  if (!householdId) return { ok: false, error: "No household." };
  if (memberUserId === user.id) return { ok: false, error: "You can't remove yourself as the owner." };

  // Only the household OWNER may remove members (findHousehold returns any
  // household the caller belongs to, owner or not).
  const { data: hh } = await supabase
    .from("households")
    .select("owner_user_id")
    .eq("id", householdId)
    .maybeSingle();
  if (hh?.owner_user_id !== user.id) return { ok: false, error: "Only the family owner can remove members." };

  const { data: removed, error } = await supabase
    .from("household_members")
    .update({ status: "removed" })
    .eq("household_id", householdId)
    .eq("user_id", memberUserId)
    .select("user_id");
  if (error) return { ok: false, error: error.message };
  if (!removed?.length) return { ok: false, error: "That person isn't a member of your family." };

  // The removed member's entitlement snapshot must be cleared. recompute is a
  // privileged RPC (service role only) — ownership was verified above.
  const admin = createAdminClient();
  if (admin) {
    const { error: recomputeErr } = await admin.rpc("recompute_entitlement", {
      p_subject_type: "user",
      p_subject_id: memberUserId,
    });
    if (recomputeErr) console.error("[household] recompute_entitlement failed:", recomputeErr.message);
  }
  revalidatePath("/dashboard/family");
  return { ok: true };
}

/** Accept a household invitation as the signed-in user. */
export async function acceptHouseholdInvitation(token: string): Promise<Result<{ householdId: string }>> {
  const { supabase, user } = await me();
  if (!user) return { ok: false, error: "Please sign in to accept this invitation." };
  const { data, error } = await supabase.rpc("accept_household_invitation", { invite_token: token });
  if (error) return { ok: false, error: error.message };
  if (!data) return { ok: false, error: "This invitation is invalid, expired, or the family's seats are full." };
  return { ok: true, data: { householdId: data as string } };
}

/**
 * Condensed invited-adult onboarding: create (or upgrade) the visitor's account
 * and drop them straight into the inviting family as a `parent`. Skips the full
 * wizard (no household/children of their own to set up) — they inherit the
 * household's membership and can immediately post jobs and message families.
 */
export async function acceptHouseholdInviteWithNewAccount(input: {
  token: string;
  firstName: string;
  email: string;
  password: string;
}): Promise<Result<{ householdId: string }>> {
  const supabase = await createClient();
  const email = String(input.email ?? "").trim();
  const firstName = String(input.firstName ?? "").trim().slice(0, 100);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: "Enter a valid email address." };
  if (String(input.password ?? "").length < 8) return { ok: false, error: "Password must be at least 8 characters." };

  // 1) Validate the invitation BEFORE touching any account/profile state, so a
  //    bogus token can't be used to skip onboarding or rewrite a profile.
  const invite = await findPendingHouseholdInvite(String(input.token ?? ""));
  if (!invite) return { ok: false, error: "This invitation is invalid or has expired." };

  let {
    data: { user },
  } = await supabase.auth.getUser();

  // 2) This form is only for NEW accounts. A signed-in permanent user accepts
  //    on the invite page itself; letting them submit here would overwrite
  //    their role / email / onboarding state.
  if (user && !user.is_anonymous) {
    return {
      ok: false,
      error: "You're already signed in. Reload this page to accept the invitation with your current account.",
    };
  }

  // 3) Respect the beta sign-up lock (same gate as the onboarding wizard).
  if (isBetaLocked()) {
    return {
      ok: false,
      error: "New sign-ups are paused during our beta. If you already have an account, use “I already have an account”.",
    };
  }

  // Bootstrap an anonymous session if the visitor is brand new, then upgrade it
  // in place (preserves auth.uid through the email/password attach).
  if (!user) {
    const { data, error } = await supabase.auth.signInAnonymously();
    if (error || !data.user) return { ok: false, error: error?.message ?? "Could not start a session." };
    user = data.user;
  }

  const { error: authError } = await supabase.auth.updateUser({ email, password: input.password });
  if (authError) {
    return { ok: false, error: `${authError.message} — if you already have an account, use “I already have an account”.` };
  }

  // 4) Join the household first; only mark the profile onboarded once that worked.
  const { data: hid, error } = await supabase.rpc("accept_household_invitation", { invite_token: input.token });
  if (error) return { ok: false, error: error.message };
  if (!hid) return { ok: false, error: "This invitation is invalid, expired, or the family's seats are full." };

  const now = new Date().toISOString();
  const { error: profileErr } = await supabase
    .from("profiles")
    .update({
      role: "parent",
      first_name: firstName || null,
      email,
      registered_at: now,
      onboarding_completed_at: now,
    })
    .eq("id", user.id);
  if (profileErr) return { ok: false, error: profileErr.message };

  return { ok: true, data: { householdId: hid as string } };
}
