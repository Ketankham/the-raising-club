import "server-only";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { emitRegistrationConfirmed } from "./notify";
import { refundEventRegistration } from "./refund";

/* eslint-disable @typescript-eslint/no-explicit-any */

function paymentIntentOf(session: Stripe.Checkout.Session): string | null {
  return typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
}

/**
 * Record the event payment row for a registration (create it if the pending
 * row is missing). event_payments is service-role-write only.
 */
async function upsertEventPayment(
  admin: SupabaseClient,
  registrationId: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const { data: existing, error: selErr } = await admin
    .from("event_payments")
    .select("id")
    .eq("registration_id", registrationId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (selErr) throw new Error(`event_payments lookup: ${selErr.message}`);

  if (existing) {
    const { error } = await admin.from("event_payments").update(fields).eq("id", existing.id);
    if (error) throw new Error(`event_payments update: ${error.message}`);
  } else {
    const { error } = await admin.from("event_payments").insert({ registration_id: registrationId, ...fields });
    if (error) throw new Error(`event_payments insert: ${error.message}`);
  }
}

/**
 * Confirm a paid event registration from a completed (and PAID) Checkout
 * session. Idempotent: only advances a pending registration, and re-recording
 * the same payment is harmless.
 *
 * If the registration was cancelled/denied while the user was paying, the
 * payment is recorded and then refunded automatically instead of leaving the
 * user charged for a registration they don't have.
 *
 * Throws on database / refund errors so the webhook returns 5xx and Stripe retries.
 */
export async function fulfillEventPayment(
  admin: SupabaseClient,
  stripe: Stripe,
  session: Stripe.Checkout.Session,
): Promise<void> {
  const md = session.metadata ?? {};
  const registrationId = md.registrationId as string | undefined;
  if (!registrationId) {
    console.error("[event fulfilment] missing registrationId", session.id);
    return; // Nothing actionable; retrying won't help.
  }

  const { data: reg, error: regErr } = await admin
    .from("event_registrations")
    .select("id, status, event_id, registrant_user_id, events(title, requires_approval, slug)")
    .eq("id", registrationId)
    .maybeSingle();
  if (regErr) throw new Error(`event_registrations lookup: ${regErr.message}`);

  const paymentIntentId = paymentIntentOf(session);
  if (!reg) {
    // Registration was deleted (e.g. event removed) — there's no row to attach
    // the payment to, so refund straight from the payment intent.
    console.error("[event fulfilment] registration not found after payment — refunding", registrationId);
    if (paymentIntentId) {
      await stripe.refunds.create(
        { payment_intent: paymentIntentId },
        { idempotencyKey: `event-orphan-refund-${paymentIntentId}` },
      );
    }
    return;
  }

  await upsertEventPayment(admin, registrationId, {
    status: "paid",
    amount_cents: session.amount_total ?? 0,
    currency: session.currency ?? "usd",
    stripe_payment_intent_id: paymentIntentId,
    stripe_checkout_session_id: session.id,
  });

  // Paid for a registration that no longer exists in an active state → refund.
  if (reg.status === "cancelled" || reg.status === "denied") {
    const refund = await refundEventRegistration(admin, stripe, registrationId);
    if (!refund.ok) throw new Error(`auto-refund failed for ${registrationId}: ${refund.message}`);
    return;
  }

  const ev: any = Array.isArray(reg.events) ? reg.events[0] : reg.events;
  const nextStatus = ev?.requires_approval ? "pending" : "confirmed";
  const wasPending = reg.status === "pending";
  if (wasPending && nextStatus !== "pending") {
    const { error } = await admin
      .from("event_registrations")
      .update({ status: nextStatus })
      .eq("id", registrationId)
      .eq("status", "pending");
    if (error) throw new Error(`event_registrations confirm: ${error.message}`);
  }

  // Notify the registrant (fail-soft; service-role create_notification).
  try {
    const amount = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: (session.currency ?? "usd").toUpperCase(),
      minimumFractionDigits: (session.amount_total ?? 0) % 100 === 0 ? 0 : 2,
    }).format((session.amount_total ?? 0) / 100);
    await admin.rpc("create_notification", {
      p_user_id: reg.registrant_user_id,
      p_type_key: "event.payment_received",
      // Template tokens are `event_name` + `amount` (not `eventName`).
      p_vars: { event_name: ev?.title ?? "your event", amount },
      p_link: ev?.slug ? `/events/${ev.slug}` : null,
    });
  } catch (e) {
    console.error("[event fulfilment] notification failed", e);
  }

  if (nextStatus === "confirmed" && wasPending) {
    await emitRegistrationConfirmed(admin, reg.event_id as string, reg.registrant_user_id as string);
  }
}

/**
 * A Checkout session expired (or its async payment failed) without payment:
 * release the place held by the pending registration so the user can retry
 * (otherwise they'd be stuck on "already registered") and others can register.
 * Only touches a still-pending registration whose payment isn't paid.
 */
export async function expireEventCheckout(admin: SupabaseClient, session: Stripe.Checkout.Session): Promise<void> {
  const registrationId = session.metadata?.registrationId as string | undefined;
  if (!registrationId) return;

  const { data: pay, error: payErr } = await admin
    .from("event_payments")
    .select("status")
    .eq("registration_id", registrationId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (payErr) throw new Error(`event_payments lookup: ${payErr.message}`);
  if (pay && pay.status !== "pending" && pay.status !== "none") return; // paid/refunded — leave it

  const { error: regErr } = await admin
    .from("event_registrations")
    .update({
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
      cancellation_reason: "checkout_expired",
    })
    .eq("id", registrationId)
    .eq("status", "pending");
  if (regErr) throw new Error(`event_registrations expire: ${regErr.message}`);

  if (pay) {
    const { error } = await admin
      .from("event_payments")
      .update({ status: "none" })
      .eq("registration_id", registrationId)
      .eq("status", "pending");
    if (error) throw new Error(`event_payments expire: ${error.message}`);
  }
}
