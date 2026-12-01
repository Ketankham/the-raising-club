import "server-only";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe/server";
import { getActiveStripeConfig } from "@/lib/payments/settings";
import { createAdminClient } from "@/lib/supabase/admin";
import { handleStripeEvent } from "@/lib/billing/webhook-handlers";

// Node runtime: signature verification needs the raw request body.
export const runtime = "nodejs";
// Never cache / prerender — Stripe is the caller, there is no session.
export const dynamic = "force-dynamic";

/**
 * Stripe webhook — POST /api/stripe/webhook.
 *
 * Lives OUTSIDE the [locale] segment: the proxy bypasses next-intl for every
 * /api/* path, so a locale-scoped route would 404 at the URL Stripe calls.
 *
 * Verifies the signature against the ACTIVE mode's webhook secret, dedupes by
 * Stripe event id (stripe_webhook_events, 0049), then dispatches to
 * handleStripeEvent (service-role writes). Any failure returns 5xx so Stripe
 * retries; error details are logged, never echoed to the caller.
 */
export async function POST(request: Request) {
  const resolved = await getStripe();
  if (!resolved) {
    return Response.json({ error: "Not configured" }, { status: 503 });
  }
  const { stripe } = resolved;
  const { webhookSecret } = await getActiveStripeConfig();
  if (!webhookSecret) {
    return Response.json({ error: "Not configured" }, { status: 503 });
  }

  const signature = request.headers.get("stripe-signature");
  if (!signature) return Response.json({ error: "Missing signature" }, { status: 400 });

  const body = await request.text();

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);
  } catch (e) {
    console.error("[stripe webhook] signature verification failed:", e instanceof Error ? e.message : e);
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }

  const admin = createAdminClient();
  if (!admin) {
    // Without the service role nothing can be persisted — make Stripe retry.
    console.error("[stripe webhook] SUPABASE_SERVICE_ROLE_KEY missing — cannot persist", event.type);
    return Response.json({ error: "Not configured" }, { status: 503 });
  }

  // Dedupe: record the event id; skip if a previous delivery already finished.
  const { error: insertErr } = await admin
    .from("stripe_webhook_events")
    .insert({ id: event.id, type: event.type });
  if (insertErr) {
    if (insertErr.code === "23505") {
      const { data: seen } = await admin
        .from("stripe_webhook_events")
        .select("processed_at")
        .eq("id", event.id)
        .maybeSingle();
      if (seen?.processed_at) return Response.json({ received: true, duplicate: true });
      // Previous attempt didn't finish (or is concurrent) — handlers are
      // idempotent, so re-processing is safe.
    } else {
      console.error("[stripe webhook] dedupe insert failed:", insertErr.message);
      return Response.json({ error: "Handler error" }, { status: 500 });
    }
  }

  try {
    await handleStripeEvent(stripe, admin, event);
  } catch (e) {
    console.error(`[stripe webhook] handler error for ${event.type}:`, e);
    return Response.json({ error: "Handler error" }, { status: 500 });
  }

  await admin
    .from("stripe_webhook_events")
    .update({ processed_at: new Date().toISOString() })
    .eq("id", event.id);

  return Response.json({ received: true });
}
