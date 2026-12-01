import "server-only";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Outcome of refunding a registration's payment.
 *  - ok:true,  refunded:true  → money returned (or already refunded earlier) and recorded.
 *  - ok:true,  refunded:false → nothing to refund (free / unpaid / no payment row).
 *  - ok:false                 → a refund WAS owed but could not be issued
 *                               (Stripe not configured, or the Stripe call failed).
 *                               Callers must NOT cancel the registration and must
 *                               surface `message` to the user.
 */
export type RefundOutcome =
  | { ok: true; refunded: boolean; amountCents: number }
  | { ok: false; refunded: false; amountCents: 0; message: string };

/**
 * Refund a paid event registration's payment and mark it refunded. Runs under
 * the SERVICE-ROLE client (event_payments is service-role-write only). Uses a
 * deterministic Stripe idempotency key so a retried call can never refund twice.
 */
export async function refundEventRegistration(
  admin: SupabaseClient,
  stripe: Stripe | null,
  registrationId: string,
): Promise<RefundOutcome> {
  const { data: pay, error } = await admin
    .from("event_payments")
    .select("status, amount_cents, stripe_payment_intent_id")
    .eq("registration_id", registrationId)
    .maybeSingle();
  if (error) {
    console.error("[events refund] payment lookup failed", error.message);
    return { ok: false, refunded: false, amountCents: 0, message: "Could not look up the payment. Please try again." };
  }

  const status = (pay as any)?.status as string | undefined;
  const amountCents = ((pay as any)?.amount_cents as number | undefined) ?? 0;
  if (status === "refunded") return { ok: true, refunded: true, amountCents };
  if (!pay || status !== "paid" || !(pay as any).stripe_payment_intent_id) {
    return { ok: true, refunded: false, amountCents: 0 };
  }

  if (!stripe) {
    // Never record a refund that didn't happen.
    return {
      ok: false,
      refunded: false,
      amountCents: 0,
      message: "Refunds are not available right now. Please contact support.",
    };
  }

  try {
    await stripe.refunds.create(
      { payment_intent: (pay as any).stripe_payment_intent_id },
      { idempotencyKey: `event-reg-refund-${registrationId}` },
    );
  } catch (e) {
    console.error("[events refund] stripe refund failed", e);
    return {
      ok: false,
      refunded: false,
      amountCents: 0,
      message: "We couldn't process the refund. Please try again or contact support.",
    };
  }

  const { error: updErr } = await admin
    .from("event_payments")
    .update({
      status: "refunded",
      refunded_amount_cents: amountCents,
      refund_method: "refund",
      refunded_at: new Date().toISOString(),
    })
    .eq("registration_id", registrationId);
  if (updErr) {
    // Money has moved; log loudly so the record can be reconciled. A retry is
    // safe (idempotency key) and will land here again.
    console.error("[events refund] refund issued but DB update failed", registrationId, updErr.message);
  }

  return { ok: true, refunded: true, amountCents };
}
