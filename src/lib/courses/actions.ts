"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe/server";
import { cancelCourseEnrollment } from "./refund";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Paid courses can be cancelled (full refund) within this window of purchase. */
const COURSE_CANCEL_WINDOW_HOURS = 48;

export type ActionResult =
  | { ok: true; data?: any }
  | { ok: false; reason: "unauthenticated" | "forbidden" | "error"; message?: string };

export type CourseCheckoutResult =
  | { ok: true; url: string }
  | { ok: false; reason: "unauthenticated" | "already_enrolled" | "free" | "error"; message?: string };

/**
 * Paid-course checkout. Re-reads price/is_free server-side; creates a Stripe
 * Checkout (mode payment). Enrollment is granted by the webhook on success.
 */
export async function startCourseCheckout(courseId: string, slug: string): Promise<CourseCheckoutResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data: course } = await supabase
    .from("courses")
    .select("id, title, price_cents, currency, is_free, status, org_id")
    .eq("id", courseId)
    .maybeSingle();
  if (!course || course.status !== "published") return { ok: false, reason: "error", message: "Course not found" };
  if (course.is_free || !course.price_cents) return { ok: false, reason: "free" };
  // A partner org's course is only sold while its owner's acceptance of the
  // current Course Partner Agreement (and fee) is on record (0053).
  if (course.org_id) {
    const { data: sellable } = await supabase.rpc("org_has_current_agreement", { target_org: course.org_id });
    if (sellable !== true) {
      return { ok: false, reason: "error", message: "This course isn't available for purchase right now." };
    }
  }

  const { data: existing } = await supabase
    .from("course_enrollments")
    .select("id")
    .eq("user_id", user.id)
    .eq("course_id", courseId)
    .neq("status", "cancelled")
    .maybeSingle();
  if (existing) return { ok: false, reason: "already_enrolled" };

  const resolved = await getStripe();
  if (!resolved) return { ok: false, reason: "error", message: "Payments are not configured yet." };

  const currency = (course.currency as string) || "usd";
  const base = (await headers()).get("origin") ?? process.env.NEXT_PUBLIC_SITE_URL ?? "";
  try {
    const session = await resolved.stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: course.price_cents as number,
            product_data: { name: course.title as string },
          },
        },
      ],
      metadata: { kind: "course", courseId: course.id as string, userId: user.id, slug, courseName: course.title as string },
      customer_email: user.email || undefined,
      success_url: `${base}/courses/${slug}?payment=success`,
      cancel_url: `${base}/courses/${slug}?payment=cancelled`,
    });
    if (!session.url) return { ok: false, reason: "error", message: "Stripe did not return a URL." };
    return { ok: true, url: session.url };
  } catch (e) {
    return { ok: false, reason: "error", message: e instanceof Error ? e.message : "Checkout failed" };
  }
}

export type CourseCancelResult =
  | { ok: true; refunded: boolean; amountCents: number }
  | { ok: false; reason: "unauthenticated" | "not_found" | "free" | "too_late" | "error"; message?: string };

/**
 * User self-cancel a PAID course purchase within 48h of buying it. Free courses
 * cannot be cancelled. Refunds + revokes access (enrollment → cancelled) +
 * notifies. The cancel write runs service-role inside cancelCourseEnrollment;
 * ownership is enforced here by scoping the lookup to the current user.
 */
export async function cancelCoursePurchase(courseId: string, slug: string): Promise<CourseCancelResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data: enr } = await supabase
    .from("course_enrollments")
    .select("id, status, paid_at, created_at, stripe_payment_intent_id, courses ( is_free )")
    .eq("user_id", user.id)
    .eq("course_id", courseId)
    .maybeSingle();
  if (!enr || (enr as any).status === "cancelled") return { ok: false, reason: "not_found" };

  const course = Array.isArray((enr as any).courses) ? (enr as any).courses[0] : (enr as any).courses;
  // Free / never-paid enrollments can't be cancelled (nothing to refund).
  if (course?.is_free || !(enr as any).stripe_payment_intent_id) return { ok: false, reason: "free" };

  const purchasedAt = (enr as any).paid_at ?? (enr as any).created_at;
  if (purchasedAt && Date.now() > +new Date(purchasedAt) + COURSE_CANCEL_WINDOW_HOURS * 3600 * 1000) {
    return { ok: false, reason: "too_late" };
  }

  const admin = createAdminClient();
  if (!admin) return { ok: false, reason: "error", message: "Refunds are not configured." };
  const resolved = await getStripe();
  const res = await cancelCourseEnrollment(admin, resolved?.stripe ?? null, (enr as any).id);
  if (!res.ok) {
    return { ok: false, reason: "error", message: res.message ?? "Could not cancel. Please try again." };
  }

  revalidatePath(`/courses/${slug}`);
  revalidatePath("/courses/my");
  return { ok: true, refunded: res.refunded, amountCents: res.amountCents };
}

async function getUserAndEnrollment(courseId: string) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, enrollmentId: null as string | null };
  const { data } = await supabase
    .from("course_enrollments")
    .select("id")
    .eq("user_id", user.id)
    .eq("course_id", courseId)
    .neq("status", "cancelled")
    .maybeSingle();
  return { supabase, user, enrollmentId: data?.id ?? null };
}

/** Enroll the current user (free). Idempotent — re-enrolling is a no-op. */
export async function enrollInCourse(courseId: string, slug: string): Promise<ActionResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  // Free enrollment only — paid courses are granted by the Stripe webhook after
  // checkout (the DB enforces this too, 0048 §7).
  const { data: course } = await supabase
    .from("courses")
    .select("status, is_free, price_cents")
    .eq("id", courseId)
    .maybeSingle();
  if (!course || course.status !== "published") {
    return { ok: false, reason: "error", message: "This course isn't available." };
  }
  if (!(course.is_free || (course.price_cents ?? 0) === 0)) {
    return { ok: false, reason: "forbidden", message: "This course needs to be purchased first." };
  }

  const { error } = await supabase
    .from("course_enrollments")
    .insert({ user_id: user.id, course_id: courseId });
  // Unique violation => already enrolled, which is fine.
  if (error && !/duplicate key|unique/i.test(error.message)) {
    const forbidden = /row-level security|policy/i.test(error.message);
    return { ok: false, reason: forbidden ? "forbidden" : "error", message: error.message };
  }
  revalidatePath(`/courses/${slug}`);
  return { ok: true };
}

/** Mark a module complete for the current learner. */
export async function completeModule(courseId: string, slug: string, moduleId: string): Promise<ActionResult> {
  const { supabase, user, enrollmentId } = await getUserAndEnrollment(courseId);
  if (!user) return { ok: false, reason: "unauthenticated" };
  if (!enrollmentId) return { ok: false, reason: "forbidden", message: "Not enrolled" };

  const { error } = await supabase
    .from("course_module_progress")
    .upsert({ enrollment_id: enrollmentId, module_id: moduleId }, { onConflict: "enrollment_id,module_id" });
  if (error) return { ok: false, reason: "error", message: error.message };

  await supabase.from("course_enrollments").update({ last_activity_at: new Date().toISOString() }).eq("id", enrollmentId);
  revalidatePath(`/courses/${slug}`);
  return { ok: true };
}

/** Record a "Pause & Notice" answer. Solved once — re-answering is ignored. */
export async function answerRevision(
  courseId: string,
  slug: string,
  questionId: string,
  optionId: string,
): Promise<ActionResult> {
  const { supabase, user, enrollmentId } = await getUserAndEnrollment(courseId);
  if (!user) return { ok: false, reason: "unauthenticated" };
  if (!enrollmentId) return { ok: false, reason: "forbidden", message: "Not enrolled" };

  const { error } = await supabase
    .from("course_revision_answers")
    .upsert(
      { enrollment_id: enrollmentId, question_id: questionId, chosen_option_id: optionId },
      { onConflict: "enrollment_id,question_id", ignoreDuplicates: true },
    );
  if (error) return { ok: false, reason: "error", message: error.message };
  return { ok: true };
}

/** Grade the Integration Moment server-side (issues cert + awards skills on pass). */
export async function submitQuiz(courseId: string, slug: string, answers: Record<string, string>): Promise<ActionResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const { data, error } = await supabase.rpc("submit_course_quiz", {
    target_course: courseId,
    answers,
  });
  if (error) return { ok: false, reason: "error", message: error.message };
  revalidatePath(`/courses/${slug}`);
  return { ok: true, data };
}
