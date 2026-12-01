import "server-only";
import type Stripe from "stripe";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncSubscriptionFromStripe } from "./sync";
import { fulfillEventPayment, expireEventCheckout } from "@/lib/events/fulfillment";
import { fulfillCoursePurchase } from "@/lib/courses/fulfillment";

/**
 * Central Stripe event dispatcher. All writes go through the service-role client.
 * Handlers must be idempotent — Stripe retries and may deliver duplicates /
 * out-of-order events (the route also dedupes by event id). Handlers THROW on
 * failure so the route returns 5xx and Stripe retries.
 *
 *  - Subscriptions (this file): customer.subscription.* + invoice.* → user_plans
 *  - Events:  checkout.session.completed / async_payment_succeeded (mode=payment,
 *             only when actually paid) + checkout.session.expired /
 *             async_payment_failed (release the held place)
 *  - Courses: checkout.session.completed / async_payment_succeeded (course metadata)
 */
export async function handleStripeEvent(
  stripe: Stripe,
  admin: AdminClient,
  event: Stripe.Event,
): Promise<void> {
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      await syncSubscriptionFromStripe(admin, sub);
      if (event.type === "customer.subscription.created") await notifySubscription(admin, sub, "subscription.activated");
      if (event.type === "customer.subscription.deleted") await notifySubscription(admin, sub, "subscription.canceled");
      break;
    }

    case "invoice.paid":
    case "invoice.payment_failed": {
      // Re-fetch the subscription so status/period are authoritative.
      const invoice = event.data.object as Stripe.Invoice;
      const subId =
        typeof (invoice as { subscription?: string | Stripe.Subscription }).subscription === "string"
          ? ((invoice as { subscription?: string }).subscription as string)
          : (invoice as { subscription?: Stripe.Subscription }).subscription?.id;
      if (subId) {
        const sub = await stripe.subscriptions.retrieve(subId);
        await syncSubscriptionFromStripe(admin, sub);
        if (event.type === "invoice.payment_failed") await notifySubscription(admin, sub, "subscription.payment_failed");
      }
      break;
    }

    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode === "subscription" && session.subscription) {
        const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
        const sub = await stripe.subscriptions.retrieve(subId);
        await syncSubscriptionFromStripe(admin, sub);
      } else if (session.mode === "payment") {
        // Delayed payment methods complete the session with payment_status
        // 'unpaid'; fulfil only once the money has actually arrived
        // (async_payment_succeeded carries payment_status 'paid').
        if (session.payment_status !== "paid") {
          console.info(`[stripe webhook] ${event.type} not yet paid (${session.payment_status})`, session.id);
          break;
        }
        const kind = session.metadata?.kind;
        if (kind === "event") await fulfillEventPayment(admin, stripe, session);
        else if (kind === "course") await fulfillCoursePurchase(admin, session);
      }
      break;
    }

    case "checkout.session.expired":
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      // Courses grant nothing until paid, so only events hold a place to release.
      if (session.mode === "payment" && session.metadata?.kind === "event") {
        await expireEventCheckout(admin, session);
      }
      break;
    }

    case "charge.refunded":
      // Refunds are initiated by our own code paths (events/refund.ts,
      // courses/refund.ts), which record them. Refunds issued directly in the
      // Stripe dashboard are not yet mirrored here.
      // TODO(refunds): mirror dashboard-initiated refunds into event_payments /
      // course_enrollments.
      console.info(`[stripe webhook] ${event.type} (not mirrored)`);
      break;

    default:
      console.info(`[stripe webhook] unhandled ${event.type}`);
  }
}

type AdminClient = NonNullable<ReturnType<typeof createAdminClient>>;

/** Fail-soft subscription notification to the checkout initiator (metadata.userId). */
async function notifySubscription(
  admin: AdminClient,
  sub: Stripe.Subscription,
  typeKey: string,
): Promise<void> {
  const userId = sub.metadata?.userId;
  if (!userId) return;
  try {
    const planId = sub.metadata?.planId;
    let planName = "your membership";
    if (planId) {
      const { data } = await admin.from("plans").select("name").eq("id", planId).maybeSingle();
      if (data?.name) planName = data.name;
    }
    await admin.rpc("create_notification", {
      p_user_id: userId,
      p_type_key: typeKey,
      p_vars: { planName },
      p_link: "/dashboard/settings",
    });
  } catch (e) {
    console.error(`[stripe webhook] ${typeKey} notification failed`, e);
  }
}
