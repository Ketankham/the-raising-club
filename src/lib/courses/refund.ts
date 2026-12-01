import "server-only";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * ok:false means nothing changed (already cancelled, or a refund was owed but
 * could not be issued) — `message` is safe to show to the user.
 */
export type CourseCancelOutcome = { ok: boolean; refunded: boolean; amountCents: number; message?: string };

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: (currency || "usd").toUpperCase(),
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

/**
 * Cancel a paid course purchase: refund the payment, mark the enrollment
 * cancelled (revokes content access), revoke the certificate + the course-proof
 * skills it awarded, revoke any org team seats granted from this purchase, and
 * notify the learner (course.cancelled). Runs under the SERVICE-ROLE client.
 *
 * If a refund is owed but can't be issued (Stripe not configured / Stripe call
 * failed) NOTHING is changed and ok:false is returned, so we never record a
 * refund that didn't happen and the action can be retried.
 */
export async function cancelCourseEnrollment(
  admin: SupabaseClient,
  stripe: Stripe | null,
  enrollmentId: string,
): Promise<CourseCancelOutcome> {
  const { data: enr } = await admin
    .from("course_enrollments")
    .select(
      "id, user_id, course_id, status, amount_cents, currency, stripe_payment_intent_id, courses ( title, slug )",
    )
    .eq("id", enrollmentId)
    .maybeSingle();
  if (!enr || (enr as any).status === "cancelled") {
    return { ok: false, refunded: false, amountCents: 0, message: "This purchase is already cancelled." };
  }

  const pi = (enr as any).stripe_payment_intent_id as string | null;
  let refunded = false;
  let refundedAmount = 0;
  if (pi) {
    if (!stripe) {
      return {
        ok: false,
        refunded: false,
        amountCents: 0,
        message: "Refunds are not available right now. Please contact support.",
      };
    }
    try {
      await stripe.refunds.create(
        { payment_intent: pi },
        { idempotencyKey: `course-enrollment-refund-${enrollmentId}` },
      );
    } catch (e) {
      console.error("[course refund] stripe refund failed", e);
      return {
        ok: false,
        refunded: false,
        amountCents: 0,
        message: "We couldn't process the refund. Please try again or contact support.",
      };
    }
    refunded = true;
    refundedAmount = (enr as any).amount_cents ?? 0;
  }

  const now = new Date().toISOString();
  const userId = (enr as any).user_id as string;
  const courseId = (enr as any).course_id as string;

  const { error: updErr } = await admin
    .from("course_enrollments")
    .update({ status: "cancelled", cancelled_at: now, refunded_amount_cents: refundedAmount })
    .eq("id", enrollmentId);
  if (updErr) {
    // Refund (if any) already went through; the idempotency key makes a retry safe.
    console.error("[course refund] enrollment update failed", enrollmentId, updErr.message);
    return { ok: false, refunded, amountCents: refundedAmount, message: "Could not cancel. Please try again." };
  }

  await revokeCourseCredentials(admin, userId, courseId);
  await revokeSeatsGrantedBy(admin, enrollmentId, now);

  const course = Array.isArray((enr as any).courses) ? (enr as any).courses[0] : (enr as any).courses;
  try {
    await admin.rpc("create_notification", {
      p_user_id: userId,
      p_type_key: "course.cancelled",
      p_vars: {
        course_name: course?.title ?? "your course",
        amount: money(refundedAmount, (enr as any).currency ?? "usd"),
      },
      p_link: course?.slug ? `/courses/${course.slug}` : null,
    });
  } catch (e) {
    console.error("[course refund] notification failed", e);
  }

  return { ok: true, refunded, amountCents: refundedAmount };
}

/**
 * A cancelled/refunded enrollment must not keep its credential: revoke the
 * certificate (verify_certificate reports revoked certs as invalid) and drop the
 * 'trc_course' proof from skills this course awarded, unless another still-valid
 * certificate of the same user covers that skill.
 */
async function revokeCourseCredentials(admin: SupabaseClient, userId: string, courseId: string) {
  const now = new Date().toISOString();
  const { error: certErr } = await admin
    .from("certificates")
    .update({ revoked_at: now })
    .eq("user_id", userId)
    .eq("course_id", courseId)
    .is("revoked_at", null);
  if (certErr) console.error("[course refund] certificate revoke failed", certErr.message);

  const { data: skills } = await admin.from("course_skills").select("skill_id").eq("course_id", courseId);
  const skillIds = (skills ?? []).map((s: any) => s.skill_id as string);
  if (!skillIds.length) return;

  // Skills still backed by another valid certificate of this user.
  const { data: otherCerts } = await admin
    .from("certificates")
    .select("course_id")
    .eq("user_id", userId)
    .neq("course_id", courseId)
    .is("revoked_at", null);
  const otherCourseIds = (otherCerts ?? []).map((c: any) => c.course_id as string);
  let stillBacked = new Set<string>();
  if (otherCourseIds.length) {
    const { data: backed } = await admin
      .from("course_skills")
      .select("skill_id")
      .in("course_id", otherCourseIds)
      .in("skill_id", skillIds);
    stillBacked = new Set((backed ?? []).map((b: any) => b.skill_id as string));
  }
  const toStrip = skillIds.filter((s) => !stillBacked.has(s));
  if (!toStrip.length) return;

  // Keep the skill as self-reported; just remove the course proof.
  const { error: skillErr } = await admin
    .from("caregiver_skill_selections")
    .update({ proof: null })
    .eq("user_id", userId)
    .eq("proof", "trc_course")
    .in("skill_id", toStrip);
  if (skillErr) console.error("[course refund] skill proof revoke failed", skillErr.message);
}

/** Revoke free org team seats that were granted from this (now refunded) purchase. */
async function revokeSeatsGrantedBy(admin: SupabaseClient, enrollmentId: string, now: string) {
  const { error } = await admin
    .from("course_enrollments")
    .update({ status: "cancelled", cancelled_at: now })
    .eq("seat_source_enrollment_id", enrollmentId)
    .neq("status", "cancelled");
  if (error) console.error("[course refund] seat revoke failed", error.message);
}
