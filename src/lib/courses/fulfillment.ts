import "server-only";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Grant course access after a successful one-time payment. Enrollment IS the
 * entitlement (course_enrollments row). Runs under service-role.
 *
 * Idempotent per payment intent: a redelivered webhook for a purchase that was
 * already fulfilled (or since cancelled/refunded) is a no-op, so a refund can't
 * be undone by Stripe retrying the original checkout event.
 *
 * If the buyer belongs to an organization, all active org members are enrolled
 * for free ("team seats"); those seats point back at the purchasing enrollment
 * so a refund revokes them too (see refund.ts).
 *
 * Throws on database errors so the webhook returns 5xx and Stripe retries.
 */
export async function fulfillCoursePurchase(admin: SupabaseClient, session: Stripe.Checkout.Session): Promise<void> {
  const md = session.metadata ?? {};
  const courseId = md.courseId as string | undefined;
  const userId = md.userId as string | undefined;
  if (!courseId || !userId) {
    console.error("[course fulfilment] missing metadata", session.id);
    return; // Nothing actionable; retrying won't help.
  }

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  const { data: existing, error: lookupErr } = await admin
    .from("course_enrollments")
    .select("id, status, stripe_payment_intent_id")
    .eq("user_id", userId)
    .eq("course_id", courseId)
    .maybeSingle();
  if (lookupErr) throw new Error(`course_enrollments lookup: ${lookupErr.message}`);

  // Already handled this exact payment (active, completed, or cancelled/refunded).
  if (existing && paymentIntentId && existing.stripe_payment_intent_id === paymentIntentId) {
    return;
  }

  // Persist the purchase so it can be refunded within the 48h window. A NEW
  // payment intent re-activates a previously-cancelled enrollment (re-purchase).
  const { data: purchase, error: upsertErr } = await admin
    .from("course_enrollments")
    .upsert(
      {
        user_id: userId,
        course_id: courseId,
        status: "active",
        amount_cents: session.amount_total ?? null,
        currency: session.currency ?? null,
        stripe_payment_intent_id: paymentIntentId,
        paid_at: new Date().toISOString(),
        cancelled_at: null,
        refunded_amount_cents: 0,
        seat_source_enrollment_id: null,
      },
      { onConflict: "user_id,course_id" },
    )
    .select("id")
    .single();
  if (upsertErr || !purchase) throw new Error(`course_enrollments upsert: ${upsertErr?.message ?? "no row"}`);

  try {
    await admin.rpc("create_notification", {
      p_user_id: userId,
      p_type_key: "course.purchased",
      p_vars: { courseName: (md.courseName as string) ?? "your course" },
      p_link: md.slug ? `/courses/${md.slug}` : null,
    });
  } catch (e) {
    console.error("[course fulfilment] notification failed", e);
  }

  await grantOrgCourseSeats(
    admin,
    userId,
    courseId,
    purchase.id as string,
    md.courseName as string | undefined,
    md.slug as string | undefined,
  );
}

async function grantOrgCourseSeats(
  admin: SupabaseClient,
  buyerUserId: string,
  courseId: string,
  purchaseEnrollmentId: string,
  courseName: string | undefined,
  courseSlug: string | undefined,
): Promise<void> {
  const { data: memberships } = await admin
    .from("organization_members")
    .select("org_id")
    .eq("user_id", buyerUserId)
    .eq("status", "active");

  if (!memberships?.length) return;

  // Team seats are for The Raising Club's own courses only. A partner org's
  // paid course is sold per learner (its revenue is shared with that org).
  const { data: course } = await admin.from("courses").select("org_id").eq("id", courseId).maybeSingle();
  if ((course as { org_id: string | null } | null)?.org_id) return;

  const orgIds = memberships.map((m: { org_id: string }) => m.org_id);

  const { data: peers } = await admin
    .from("organization_members")
    .select("user_id")
    .in("org_id", orgIds)
    .eq("status", "active")
    .neq("user_id", buyerUserId);

  if (!peers?.length) return;

  const peerIds = Array.from(new Set(peers.map((p: { user_id: string }) => p.user_id)));

  // Only members WITHOUT an existing enrollment get a new seat; existing rows
  // (active, completed, own purchases, or cancelled) are left untouched.
  const { data: already } = await admin
    .from("course_enrollments")
    .select("user_id")
    .eq("course_id", courseId)
    .in("user_id", peerIds);
  const enrolled = new Set((already ?? []).map((r: { user_id: string }) => r.user_id));
  const newSeatIds = peerIds.filter((id) => !enrolled.has(id));
  if (!newSeatIds.length) return;

  const rows = newSeatIds.map((uid) => ({
    user_id: uid,
    course_id: courseId,
    status: "active",
    paid_at: null,
    amount_cents: 0,
    cancelled_at: null,
    refunded_amount_cents: 0,
    seat_source_enrollment_id: purchaseEnrollmentId,
  }));

  const { error } = await admin
    .from("course_enrollments")
    .upsert(rows, { onConflict: "user_id,course_id", ignoreDuplicates: true });
  if (error) {
    // Seats are a bonus — log, don't fail the buyer's fulfilment.
    console.error("[course fulfilment] org seat grant failed", error.message);
    return;
  }

  for (const uid of newSeatIds) {
    try {
      await admin.rpc("create_notification", {
        p_user_id: uid,
        p_type_key: "course.purchased",
        p_vars: { courseName: courseName ?? "a course" },
        p_link: courseSlug ? `/courses/${courseSlug}` : null,
      });
    } catch {
      // Non-fatal — carry on.
    }
  }
}
