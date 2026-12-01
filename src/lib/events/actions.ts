"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe/server";
import { createAccount } from "@/lib/onboarding/actions";
import { FLOW_VERSION } from "@/lib/onboarding/flow";
import { emitRegistrationConfirmed, emitRegistrationCancelled } from "./notify";
import { refundEventRegistration } from "./refund";
import { isBetaLocked } from "@/lib/beta";
import { getLocale } from "next-intl/server";
import { routing } from "@/i18n/routing";
import type { RegistrationPayload } from "./types";

export type ToggleSaveResult =
  | { ok: true; saved: boolean }
  | { ok: false; reason: "unauthenticated" | "error" };

/**
 * Toggle "Save for later" for the current user. Returns `unauthenticated` so the
 * client can route guests to sign-in (saving requires an account). RLS ensures a
 * user can only write their own rows.
 */
export async function toggleSaveEvent(eventId: string): Promise<ToggleSaveResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data: existing } = await supabase
    .from("event_saves")
    .select("event_id")
    .eq("user_id", user.id)
    .eq("event_id", eventId)
    .maybeSingle();

  if (existing) {
    const { error } = await supabase
      .from("event_saves")
      .delete()
      .eq("user_id", user.id)
      .eq("event_id", eventId);
    if (error) return { ok: false, reason: "error" };
    revalidatePath("/events");
    return { ok: true, saved: false };
  }

  const { error } = await supabase
    .from("event_saves")
    .insert({ user_id: user.id, event_id: eventId });
  if (error) return { ok: false, reason: "error" };
  revalidatePath("/events");
  return { ok: true, saved: true };
}

// ---------------------------------------------------------------------------
// Guest registration: minimal account, defer onboarding ("register first")
// ---------------------------------------------------------------------------
export type GuestSessionResult = { ok: true } | { ok: false; error: string };

/**
 * Ensure the visitor has *some* Supabase session so the register wizard can run
 * with a real `auth.uid` (RLS + `getRegistrationContext` need one). Creates an
 * anonymous user when signed out; a no-op for an existing (anon or permanent)
 * session. Called by the guest bootstrapper on the register page before the
 * wizard renders.
 */
export async function ensureGuestSession(): Promise<GuestSessionResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) return { ok: true };
  const { error } = await supabase.auth.signInAnonymously();
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

export type RegistrationAccountResult = { ok: true } | { ok: false; error: string };

/**
 * Inline "create account" step of the register wizard (register-first,
 * onboard-later). Upgrades the anonymous visitor to a permanent parent/member
 * account WITHOUT running the full onboarding flow, then seeds
 * `onboarding_progress` so the site-wide "finish onboarding" banner can resume
 * them straight into the remaining member steps (goals → children → complete)
 * and never re-prompts for an account. `email already in use` bubbles up so the
 * UI can point the visitor at sign-in.
 */
export async function startRegistrationAccount(input: {
  name: string;
  email: string;
  password: string;
}): Promise<RegistrationAccountResult> {
  // Beta lock (LIVE): no new accounts — same rule as the onboarding wizard.
  if (isBetaLocked()) return { ok: false, error: "Sign-ups are paused during the beta. Please sign in instead." };
  const supabase = await createClient();
  let {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    const { data, error } = await supabase.auth.signInAnonymously();
    if (error || !data.user) return { ok: false, error: error?.message ?? "Could not start session" };
    user = data.user;
  }

  // Reuse the onboarding anon→permanent upgrade (sets email, name, registered_at).
  const name = input.name.trim();
  const [first, ...rest] = name.split(/\s+/);
  const res = await createAccount({
    email: input.email,
    password: input.password,
    profile: {
      first_name: first || undefined,
      last_name: rest.length ? rest.join(" ") : undefined,
      preferred_name: name || undefined,
    },
  });
  if (!res.ok) return { ok: false, error: res.error };

  // Member by default ("Member Onboarding") — role-select is skipped.
  // Only when no role was chosen yet — never overwrite an existing role.
  const { error: roleErr } = await supabase
    .from("profiles")
    .update({ role: "parent" })
    .eq("id", user.id)
    .is("role", null);
  if (roleErr) return { ok: false, error: roleErr.message };

  // Seed deferred onboarding so /onboarding/resume lands at `goals` (the account
  // step is already done and must not be shown again).
  await supabase.from("onboarding_progress").upsert(
    {
      user_id: user.id,
      flow_version: FLOW_VERSION,
      role: "parent",
      current_step: "goals",
      completed_steps: ["role-select", "ways-to-use", "profile"],
      status: "in_progress",
    },
    { onConflict: "user_id" },
  );

  revalidatePath("/", "layout");
  return { ok: true };
}

export type RegisterResult =
  | { ok: true; registrationId: string; status: string }
  | { ok: false; reason: "unauthenticated" | "payment_required" | "already_registered" | "full" | "error"; message?: string };


const FULL_MESSAGE = "Sorry — this event is full.";

/** Pre-check capacity for `childCount` more children / `adultCount` adults.
 *  Returns the status to register with ('waitlisted' when full + waitlist on),
 *  or null when full with no waitlist. The DB re-checks under a row lock
 *  (0048 §8), so a race surfaces as EVENT_FULL from the insert. */
async function capacityStatus(
  supabase: Awaited<ReturnType<typeof createClient>>,
  ev: { id: string; child_capacity: number | null; adult_capacity: number | null; waitlist_enabled: boolean },
  childCount: number,
  adultCount: number,
): Promise<"ok" | "waitlisted" | null> {
  let full = false;
  if (ev.child_capacity != null && childCount > 0) {
    const { data } = await supabase.rpc("event_confirmed_child_count", { target_event: ev.id });
    if ((typeof data === "number" ? data : 0) + childCount > ev.child_capacity) full = true;
  }
  if (!full && ev.adult_capacity != null && adultCount > 0) {
    const { data } = await supabase.rpc("event_active_adult_count", { target_event: ev.id });
    if ((typeof data === "number" ? data : 0) + adultCount > ev.adult_capacity) full = true;
  }
  if (!full) return "ok";
  return ev.waitlist_enabled ? "waitlisted" : null;
}

function isEventFullError(message: string | undefined): boolean {
  return !!message && /EVENT_FULL/.test(message);
}

/** Locale prefix for absolute URLs (localePrefix 'as-needed'). */
async function localePrefix(): Promise<string> {
  try {
    const locale = await getLocale();
    return locale && locale !== routing.defaultLocale ? `/${locale}` : "";
  } catch {
    return "";
  }
}

/**
 * Create a registration (the end of the wizard). For now this is only called for
 * FREE/included events — paid events stop at the Stripe placeholder in the UI.
 * Writes the registration + per-child rows + emergency contact / pickup + waiver
 * acceptances. The event price/approval are re-read server-side (never trusted
 * from the client). RLS ensures the user can only write their own rows.
 */
export async function createRegistration(payload: RegistrationPayload): Promise<RegisterResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data: ev } = await supabase
    .from("events")
    .select("id, status, price_model, price_cents, requires_approval, child_capacity, adult_capacity, waitlist_enabled")
    .eq("id", payload.eventId)
    .maybeSingle();
  if (!ev) return { ok: false, reason: "error", message: "Event not found" };
  if (ev.status !== "published") {
    return { ok: false, reason: "error", message: "Registration is closed for this event." };
  }

  const isFree = ev.price_model === "included" || ev.price_cents === 0;
  if (!isFree) {
    // Guard: paid registration must go through payment (not yet wired).
    return { ok: false, reason: "payment_required" };
  }

  // Block a duplicate active registration.
  const { data: existing } = await supabase
    .from("event_registrations")
    .select("id")
    .eq("event_id", ev.id)
    .eq("registrant_user_id", user.id)
    .not("status", "in", "(cancelled,denied)")
    .maybeSingle();
  if (existing) return { ok: false, reason: "already_registered" };

  const cap = await capacityStatus(supabase, ev, payload.children.length, payload.adultCount);
  if (cap === null) return { ok: false, reason: "full", message: FULL_MESSAGE };
  const status = cap === "waitlisted" ? "waitlisted" : ev.requires_approval ? "pending" : "confirmed";

  const { data: reg, error: regErr } = await supabase
    .from("event_registrations")
    .insert({
      event_id: ev.id,
      registrant_user_id: user.id,
      status,
      adult_count: payload.adultCount,
      contact_email: payload.contactEmail,
      contact_phone: payload.contactPhone ?? null,
    })
    .select("id")
    .single();
  if (regErr || !reg) {
    if (isEventFullError(regErr?.message)) return { ok: false, reason: "full", message: FULL_MESSAGE };
    return { ok: false, reason: "error", message: "Could not register. Please try again." };
  }

  const regId = reg.id;
  const detail = await writeRegistrationDetails(supabase, user.id, regId, payload);
  if (!detail.ok) {
    // Don't leave a half-written registration holding a place.
    await supabase.from("event_registrations").delete().eq("id", regId);
    if (isEventFullError(detail.error)) return { ok: false, reason: "full", message: FULL_MESSAGE };
    return { ok: false, reason: "error", message: "Could not register. Please try again." };
  }

  // Confirmation notification — only when actually confirmed (approval-required
  // events stay "pending" and get notified on approval instead).
  if (status === "confirmed") {
    await emitRegistrationConfirmed(supabase, ev.id, user.id);
  }

  revalidatePath("/events");
  return { ok: true, registrationId: regId, status };
}

// Shared registration detail inserts (children / contacts / pickup / waivers).
type EventsSupa = Awaited<ReturnType<typeof createClient>>;
async function writeRegistrationDetails(
  supabase: EventsSupa,
  userId: string,
  regId: string,
  payload: RegistrationPayload,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (payload.children.length) {
    const rows = payload.children.map((c) => ({
      registration_id: regId,
      child_id: c.childId ?? null,
      display_pet_name: c.petName ?? null,
      birth_month: c.birthMonth,
      birth_year: c.birthYear,
      support_needs: payload.supportNeeds,
      support_note: payload.supportNote ?? null,
    }));
    const { error } = await supabase.from("event_registration_children").insert(rows);
    if (error) return { ok: false, error: error.message };
  }

  if (payload.emergencyContact?.name && payload.emergencyContact.phone) {
    const { error } = await supabase.from("emergency_contacts").insert({
      registration_id: regId,
      name: payload.emergencyContact.name,
      phone: payload.emergencyContact.phone,
      relationship: payload.emergencyContact.relationship ?? null,
    });
    if (error) return { ok: false, error: error.message };
  }

  if (payload.pickup?.name && payload.pickup.phone) {
    const { error } = await supabase.from("authorized_pickups").insert({
      registration_id: regId,
      name: payload.pickup.name,
      phone: payload.pickup.phone,
      relationship: payload.pickup.relationship ?? null,
    });
    if (error) return { ok: false, error: error.message };
  }

  if (payload.waiverAcceptances.length) {
    const rows = payload.waiverAcceptances.map((w) => ({
      user_id: userId,
      waiver_id: w.waiverId,
      registration_id: regId,
      media_consent: w.mediaConsent ?? "not_set",
    }));
    const { error } = await supabase.from("waiver_acceptances").insert(rows);
    if (error) return { ok: false, error: error.message };
  }
  return { ok: true };
}

export type EventCheckoutResult =
  | { ok: true; url: string }
  | { ok: false; reason: "unauthenticated" | "already_registered" | "not_payable" | "full" | "error"; message?: string };

/**
 * Paid-event registration: re-read price server-side, create a PENDING
 * registration + a pending event_payments row, then a Stripe Checkout session.
 * The webhook confirms the registration on payment. Never trusts client price.
 */
export async function startEventCheckout(payload: RegistrationPayload): Promise<EventCheckoutResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data: ev } = await supabase
    .from("events")
    .select("id, slug, title, status, price_model, price_cents, currency, requires_approval, child_capacity, adult_capacity, waitlist_enabled")
    .eq("id", payload.eventId)
    .maybeSingle();
  if (!ev) return { ok: false, reason: "error", message: "Event not found" };
  if (ev.status !== "published") {
    return { ok: false, reason: "error", message: "Registration is closed for this event." };
  }

  const isFree = ev.price_model === "included" || ev.price_cents === 0;
  if (isFree) return { ok: false, reason: "not_payable", message: "This event is free." };

  const admin = createAdminClient();
  const resolved = await getStripe();
  if (!resolved || !admin) return { ok: false, reason: "error", message: "Payments are not configured yet." };
  const { stripe } = resolved;

  const { data: existing } = await supabase
    .from("event_registrations")
    .select("id, status")
    .eq("event_id", ev.id)
    .eq("registrant_user_id", user.id)
    .not("status", "in", "(cancelled,denied)")
    .maybeSingle();
  if (existing) {
    // An abandoned checkout leaves a 'pending' registration with an unpaid
    // payment row — release it so the user can start a fresh checkout
    // (otherwise they're stuck on "already registered" until Stripe expires it).
    const { data: pay } = await admin
      .from("event_payments")
      .select("status")
      .eq("registration_id", existing.id)
      .maybeSingle();
    const unpaid = existing.status === "pending" && (!pay || pay.status === "pending" || pay.status === "none");
    if (!unpaid) return { ok: false, reason: "already_registered" };
    await admin
      .from("event_registrations")
      .update({ status: "cancelled", cancelled_at: new Date().toISOString(), cancellation_reason: "checkout_restarted" })
      .eq("id", existing.id);
    await admin.from("event_payments").update({ status: "none" }).eq("registration_id", existing.id).eq("status", "pending");
  }

  // Paid events don't use the waitlist (no charge for a place we can't give).
  const cap = await capacityStatus(supabase, ev, payload.children.length, payload.adultCount);
  if (cap !== "ok") return { ok: false, reason: "full", message: FULL_MESSAGE };

  // Pending registration (capacity held while they pay).
  const { data: reg, error: regErr } = await supabase
    .from("event_registrations")
    .insert({
      event_id: ev.id,
      registrant_user_id: user.id,
      status: "pending",
      adult_count: payload.adultCount,
      contact_email: payload.contactEmail,
      contact_phone: payload.contactPhone ?? null,
    })
    .select("id")
    .single();
  if (regErr || !reg) {
    if (isEventFullError(regErr?.message)) return { ok: false, reason: "full", message: FULL_MESSAGE };
    return { ok: false, reason: "error", message: "Could not start registration. Please try again." };
  }
  const regId = reg.id;

  const detail = await writeRegistrationDetails(supabase, user.id, regId, payload);
  if (!detail.ok) {
    await supabase.from("event_registrations").delete().eq("id", regId);
    if (isEventFullError(detail.error)) return { ok: false, reason: "full", message: FULL_MESSAGE };
    return { ok: false, reason: "error", message: "Could not start registration. Please try again." };
  }

  const amount = ev.price_cents as number;
  const currency = (ev.currency as string) || "usd";
  // event_payments is service-role write only (the user-client insert here used
  // to fail silently under RLS, so no pending payment row was ever recorded).
  const { error: payErr } = await admin.from("event_payments").insert({
    registration_id: regId,
    amount_cents: amount,
    currency,
    status: "pending",
  });
  if (payErr) {
    await supabase.from("event_registrations").delete().eq("id", regId);
    return { ok: false, reason: "error", message: "Could not start checkout. Please try again." };
  }

  const base = ((await headers()).get("origin") ?? process.env.NEXT_PUBLIC_SITE_URL ?? "") + (await localePrefix());
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      // Release the held place quickly if checkout is abandoned (Stripe min 30m);
      // the webhook's checkout.session.expired handler cancels the registration.
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: amount,
            product_data: { name: ev.title as string },
          },
        },
      ],
      metadata: { kind: "event", registrationId: regId, eventId: ev.id as string, userId: user.id },
      customer_email: payload.contactEmail || user.email || undefined,
      // After paying, land on the dashboard; the webhook confirms the
      // registration + fires the "You're registered" notification.
      success_url: `${base}/dashboard?event=registered&slug=${ev.slug}`,
      cancel_url: `${base}/events/${ev.slug}/register?payment=cancelled`,
    });
    if (!session.url) return { ok: false, reason: "error", message: "Stripe did not return a URL." };

    await admin
      .from("event_payments")
      .update({ stripe_checkout_session_id: session.id })
      .eq("registration_id", regId);

    return { ok: true, url: session.url };
  } catch (e) {
    console.error("[events] checkout failed", e);
    // Free the held place; nothing was charged.
    await admin.from("event_registrations").update({ status: "cancelled", cancelled_at: new Date().toISOString(), cancellation_reason: "checkout_failed" }).eq("id", regId);
    await admin.from("event_payments").update({ status: "none" }).eq("registration_id", regId);
    return { ok: false, reason: "error", message: "Could not start checkout. Please try again." };
  }
}

export type CancelResult =
  | { ok: true }
  | { ok: false; reason: "unauthenticated" | "not_found" | "too_late" | "error"; message?: string };

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Cancel the current user's registration. Re-checks the cancellation cutoff
 * server-side (never trusts the client) and frees the child capacity by setting
 * status = cancelled. Paid refunds/credits arrive with the Stripe milestone.
 */
export async function cancelRegistration(registrationId: string): Promise<CancelResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  // RLS (owns_registration) ensures we can only read/update our own row.
  const { data: reg } = await supabase
    .from("event_registrations")
    .select(
      `id, event_id, status,
       events ( slug, cancellation_cutoff_hours, event_sessions ( starts_at ) )`,
    )
    .eq("id", registrationId)
    .eq("registrant_user_id", user.id)
    .maybeSingle();
  if (!reg) return { ok: false, reason: "not_found" };

  const ev = (reg as any).events;
  const cutoffH = ev?.cancellation_cutoff_hours ?? 48;
  const starts = (ev?.event_sessions ?? [])
    .map((s: any) => +new Date(s.starts_at))
    .sort((a: number, b: number) => a - b);
  // Cutoff is measured from the FIRST session. Once the event has started (or
  // ended) it can no longer be cancelled/refunded — previously only future
  // sessions were considered, so a finished event became cancellable again.
  const firstStart = starts[0];
  if (firstStart && Date.now() > firstStart - cutoffH * 3600 * 1000) {
    return { ok: false, reason: "too_late" };
  }

  // Refund FIRST (service role — event_payments is not user-writable). If the
  // refund fails, keep the registration so the user can retry instead of
  // ending up cancelled-but-unrefunded.
  const admin = createAdminClient();
  if (!admin) return { ok: false, reason: "error", message: "Cancellations are temporarily unavailable." };
  const resolved = await getStripe();
  const refund = await refundEventRegistration(admin, resolved?.stripe ?? null, registrationId);
  if (!refund.ok) return { ok: false, reason: "error", message: refund.message };

  const { data: updated, error } = await supabase
    .from("event_registrations")
    .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
    .eq("id", registrationId)
    .select("id")
    .maybeSingle();
  if (error || !updated) return { ok: false, reason: "error", message: "Could not cancel. Please try again." };

  // The registrant gets the cancellation notification. Cancelling removes
  // content access — cancelled rows are excluded from getMyRegistration.
  await emitRegistrationCancelled(admin, (reg as any).event_id, user.id);

  if (ev?.slug) revalidatePath(`/events/${ev.slug}`);
  revalidatePath("/events");
  revalidatePath("/events/my");
  return { ok: true };
}

export type CheckInResult =
  | { ok: true; alreadyCheckedIn: boolean; checkedInAt: string }
  | {
      ok: false;
      reason: "unauthenticated" | "not_registered" | "not_confirmed" | "error";
      message?: string;
    };

/**
 * Self check-in: the registrant scans the event's QR code (or follows its
 * link), lands on /events/[slug]/check-in, and confirms they're present. No
 * rewards — this only marks attendance. RLS (`event_reg_owner`) already
 * scopes the update to the caller's own registration row, so ownership is
 * enforced by the query filter + RLS together, matching this file's other
 * actions. Idempotent: re-confirming an already-checked-in registration is a
 * no-op that returns the original timestamp.
 */
export async function checkInMyRegistration(eventId: string, slug: string): Promise<CheckInResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data: reg } = await supabase
    .from("event_registrations")
    .select("id, status, checked_in_at")
    .eq("event_id", eventId)
    .eq("registrant_user_id", user.id)
    .not("status", "in", "(cancelled,denied)")
    .maybeSingle();
  if (!reg) return { ok: false, reason: "not_registered" };
  if (reg.status !== "confirmed") return { ok: false, reason: "not_confirmed" };

  if (reg.checked_in_at) {
    return { ok: true, alreadyCheckedIn: true, checkedInAt: reg.checked_in_at };
  }

  const now = new Date().toISOString();
  const { error } = await supabase
    .from("event_registrations")
    .update({ checked_in_at: now })
    .eq("id", reg.id);
  if (error) return { ok: false, reason: "error", message: error.message };

  // Best-effort: reflect it on the roster's per-child attendance too (only
  // rows still "registered" — leaves organizer-set no_show/cancelled alone).
  await supabase
    .from("event_registration_children")
    .update({ attendance_status: "attended", checked_in_at: now })
    .eq("registration_id", reg.id)
    .eq("attendance_status", "registered");

  revalidatePath(`/events/${slug}/check-in`);
  revalidatePath("/events/my");
  return { ok: true, alreadyCheckedIn: false, checkedInAt: now };
}

export type MessageResult = { ok: true } | { ok: false; reason: "unauthenticated" | "error" };

/**
 * "Contact the organizer" from the event detail Message tab.
 * TODO: persist + email the host once an event-messages table / mailer exists.
 * For now it only authenticates and validates the input (no delivery yet).
 */
export async function sendOrganizerMessage(
  _eventId: string,
  subject: string,
  body: string,
): Promise<MessageResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };
  if (!subject.trim() || !body.trim()) return { ok: false, reason: "error" };
  // No messages table yet — delivery is wired up in a later milestone.
  return { ok: true };
}
