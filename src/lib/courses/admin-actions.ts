"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe/server";
import { cancelCourseEnrollment } from "./refund";
import { sanitizeRichHtml } from "@/lib/sanitize-html";
import { emitNotification } from "@/lib/notifications/emit";
import type { CourseEditorInput, BundleInput, SaveResult } from "./types";
import { orgCourseReadiness, missingRequired } from "./readiness";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type AdminCourseCancelResult =
  | { ok: true; refunded: boolean; amountCents: number }
  | { ok: false; message?: string };

/**
 * Admin cancels a learner's course purchase + refunds it. Admin-only; the cancel
 * runs service-role (refund + enrollment → cancelled + course.cancelled notif).
 */
export async function adminCancelCourseEnrollment(
  enrollmentId: string,
  courseId: string,
): Promise<AdminCourseCancelResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Not signed in" };
  const { data: me } = await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle();
  if ((me as any)?.role !== "admin") return { ok: false, message: "Forbidden" };

  const admin = createAdminClient();
  if (!admin) return { ok: false, message: "Refunds are not configured." };
  const resolved = await getStripe();
  const res = await cancelCourseEnrollment(admin, resolved?.stripe ?? null, enrollmentId);
  if (!res.ok) return { ok: false, message: res.message ?? "Could not cancel (already cancelled?)." };

  revalidatePath(`/admin/courses/${courseId}/enrollees`);
  return { ok: true, refunded: res.refunded, amountCents: res.amountCents };
}

type Supa = Awaited<ReturnType<typeof createClient>>;

/**
 * Who may author courses: a platform admin, or an owner/admin of an
 * organization a platform admin enabled for course authoring (0050). Server
 * actions are public POST endpoints, so this is enforced here AND in RLS.
 */
async function requireCourseAuthor(): Promise<
  | { ok: true; supabase: Supa; userId: string; isAdmin: boolean; authorOrgIds: string[] }
  | { ok: false; result: SaveResult }
> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, result: { ok: false, reason: "unauthenticated" } };
  const { data: me } = await supabase
    .from("profiles")
    .select("role, deactivated_at")
    .eq("id", user.id)
    .maybeSingle();
  if (!me || (me as any).deactivated_at) return { ok: false, result: { ok: false, reason: "forbidden" } };
  if ((me as any).role === "admin") {
    return { ok: true, supabase, userId: user.id, isAdmin: true, authorOrgIds: [] };
  }
  const authorOrgIds = await myCourseAuthorOrgIds(supabase, user.id);
  if (authorOrgIds.length === 0) return { ok: false, result: { ok: false, reason: "forbidden" } };
  return { ok: true, supabase, userId: user.id, isAdmin: false, authorOrgIds };
}

/** Orgs where the user is an active owner/admin AND course authoring is enabled. */
async function myCourseAuthorOrgIds(supabase: Supa, userId: string): Promise<string[]> {
  const { data } = await supabase
    .from("organization_members")
    .select("org_id, organizations!inner ( can_author_courses )")
    .eq("user_id", userId)
    .eq("status", "active")
    .in("member_role", ["owner", "admin"])
    .eq("organizations.can_author_courses", true);
  return (data ?? []).map((r: any) => r.org_id as string);
}

/** Bundles, refunds and reviews stay platform-admin only. */
async function requirePlatformAdmin(): Promise<
  { ok: true; supabase: Supa; userId: string } | { ok: false; result: SaveResult }
> {
  const auth = await requireCourseAuthor();
  if (!auth.ok) return auth;
  if (!auth.isAdmin) return { ok: false, result: { ok: false, reason: "forbidden" } };
  return { ok: true, supabase: auth.supabase, userId: auth.userId };
}

function revalidateCourseLists(courseId?: string) {
  revalidatePath("/admin/courses");
  revalidatePath("/admin/courses/review");
  revalidatePath("/manage/courses");
  revalidatePath("/courses");
  if (courseId) {
    revalidatePath(`/admin/courses/${courseId}/edit`);
    revalidatePath(`/manage/courses/${courseId}/edit`);
  }
}

/** Keep the original publish date across edits; only stamp it on first publish. */
function nextPublishedAt(status: string, current: string | null | undefined): string | null {
  if (status !== "published") return null;
  return current ?? new Date().toISOString();
}

function slugify(title: string, fallback: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${base || fallback}-${suffix}`;
}

/** Write the given rows (each carries a stable id), then delete any rows in
 *  the same scope that are no longer present. Preserves ids => learner progress
 *  tied to module/question ids survives edits.
 *
 *  Deliberately NOT an upsert: course_modules / course_module_resources only
 *  grant SELECT on some columns (0048 §16 hides body / video_url / url from
 *  direct reads), and Postgres refuses INSERT ... ON CONFLICT DO UPDATE on
 *  such a table under RLS ("permission denied for table course_modules").
 *  Plain INSERT for new ids + UPDATE by id for existing ones only needs the
 *  readable `id` column. */
async function syncRows(
  supabase: any,
  table: string,
  rows: any[],
  scopeCol: string,
  scopeId: string,
) {
  if (rows.length) {
    const { data: existing, error: readErr } = await supabase
      .from(table)
      .select("id")
      .eq(scopeCol, scopeId);
    if (readErr) throw new Error(`${table}: ${readErr.message}`);
    const have = new Set<string>((existing ?? []).map((r: { id: string }) => r.id));

    const fresh = rows.filter((r) => !have.has(r.id));
    if (fresh.length) {
      const { error } = await supabase.from(table).insert(fresh);
      if (error) throw new Error(`${table}: ${error.message}`);
    }
    const changed = rows.filter((r) => have.has(r.id));
    const results = await Promise.all(
      changed.map(({ id, ...rest }) => supabase.from(table).update(rest).eq("id", id)),
    );
    const failed = results.find((r: { error: { message: string } | null }) => r.error);
    if (failed) throw new Error(`${table}: ${failed.error.message}`);
  }
  const ids = rows.map((r) => r.id);
  let del = supabase.from(table).delete().eq(scopeCol, scopeId);
  if (ids.length) del = del.not("id", "in", `(${ids.join(",")})`);
  const { error } = await del;
  if (error) throw new Error(`${table} prune: ${error.message}`);
}

// ---------------------------------------------------------------------------
// Create : a minimal draft course, then redirect to the full editor.
// ---------------------------------------------------------------------------
export async function createCourse(title: string, orgId?: string | null): Promise<SaveResult> {
  const auth = await requireCourseAuthor();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;

  // Admins create TRC courses (or, if they pass one, a course for an org).
  // Org authors always create for one of THEIR enabled orgs.
  const owningOrg: string | null = auth.isAdmin ? orgId ?? null : orgId ?? auth.authorOrgIds[0] ?? null;
  if (!auth.isAdmin && (!owningOrg || !auth.authorOrgIds.includes(owningOrg))) {
    return { ok: false, reason: "forbidden" };
  }

  const slug = slugify(title, "course");
  const { data, error } = await supabase
    .from("courses")
    .insert({
      title: title.trim() || "Untitled course",
      slug,
      created_by: auth.userId,
      status: "draft",
      org_id: owningOrg,
    })
    .select("id, slug")
    .single();

  if (error) {
    const forbidden = /row-level security|policy/i.test(error.message);
    return { ok: false, reason: forbidden ? "forbidden" : "error", message: forbidden ? undefined : error.message };
  }
  revalidateCourseLists();
  return { ok: true, id: data.id, slug: data.slug };
}

// ---------------------------------------------------------------------------
// Save the full course tree.
// ---------------------------------------------------------------------------
export async function saveCourseStructure(input: CourseEditorInput): Promise<SaveResult> {
  const auth = await requireCourseAuthor();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;

  const courseId = input.id;

  try {
    const { data: current } = await supabase
      .from("courses")
      .select("published_at, status, org_id")
      .eq("id", courseId)
      .maybeSingle();
    if (!current) return { ok: false, reason: "forbidden" };

    // Org authors can't publish, price or feature (admins review + publish);
    // the DB enforces the same rules (0050) — mirrored here so the save is honest.
    const isOrgCourse = !!(current as any).org_id;
    const status =
      !auth.isAdmin && input.status === "published" && (current as any).status !== "published"
        ? ((current as any).status as typeof input.status)
        : input.status;
    const audience = isOrgCourse ? input.audience : "public";
    // Members-only courses are always free; org prices are USD $5-$500 (0052).
    const isFree = audience === "org_members" ? true : input.isFree;
    if (isOrgCourse && !isFree && (input.priceCents < 500 || input.priceCents > 50000)) {
      return { ok: false, reason: "error", message: "Set a price between $5 and $500, or make the course free." };
    }

    // 1) Course basics.
    const { data: updated, error: courseErr } = await supabase
      .from("courses")
      .update({
        title: input.title.trim() || "Untitled course",
        subtitle: input.subtitle || null,
        summary: input.summary || null,
        description: input.description || null,
        cover_image_url: input.coverImageUrl || null,
        intro_video_provider: input.introVideoProvider,
        intro_video_url: input.introVideoUrl || null,
        status,
        audience,
        category_id: input.categoryId,
        approach_id: input.approachId,
        care_type: input.careType,
        age_min_months: input.ageMinMonths,
        age_max_months: input.ageMaxMonths,
        is_free: isFree,
        price_cents: isFree ? 0 : input.priceCents,
        compare_at_price_cents: isFree ? null : input.compareAtPriceCents,
        estimated_learning_minutes: input.estimatedLearningMinutes,
        mode: input.mode || "Online · Self-paced",
        skip_to_cert_enabled: input.skipToCertEnabled,
        is_featured: auth.isAdmin ? input.isFeatured : false,
        published_at: nextPublishedAt(status, (current as any)?.published_at),
      })
      .eq("id", courseId)
      .select("id, slug")
      .maybeSingle();
    if (courseErr) throw new Error(courseErr.message);
    if (!updated) return { ok: false, reason: "forbidden" }; // RLS filtered it out

    // 2) Flatten the tree into per-table row sets (positions from array order).
    const chapters: any[] = [];
    const modules: any[] = [];
    const resources: any[] = [];
    const revQuestions: any[] = [];
    const revOptions: any[] = [];

    input.chapters.forEach((ch, ci) => {
      chapters.push({
        id: ch.id,
        course_id: courseId,
        title: ch.title.trim() || "Untitled chapter",
        summary: ch.summary || null,
        position: ci,
      });
      ch.modules.forEach((m, mi) => {
        modules.push({
          id: m.id,
          course_id: courseId,
          chapter_id: ch.id,
          title: m.title.trim() || "Untitled module",
          // Defence in depth: also sanitized at render time.
          body: m.body ? sanitizeRichHtml(m.body) || null : null,
          video_provider: m.videoProvider,
          video_url: m.videoUrl || null,
          est_minutes: m.estMinutes,
          position: mi,
        });
        m.resources
          .filter((r) => r.label.trim() && (r.url.trim() || r.filePath))
          .forEach((r, ri) => {
            resources.push({
              id: r.id,
              course_id: courseId,
              module_id: m.id,
              label: r.label.trim(),
              kind: r.kind,
              url: r.url.trim() || null,
              file_path: r.filePath,
              position: ri,
            });
          });
        const rq = m.revisionQuestion;
        if (rq && rq.prompt.trim()) {
          revQuestions.push({
            id: rq.id,
            course_id: courseId,
            module_id: m.id,
            prompt: rq.prompt.trim(),
            position: 0,
          });
          rq.options
            .filter((o) => o.body.trim())
            .forEach((o, oi) => {
              revOptions.push({
                id: o.id,
                course_id: courseId,
                question_id: rq.id,
                body: o.body.trim(),
                explanation: o.explanation || null,
                is_recommended: o.isRecommended,
                position: oi,
              });
            });
        }
      });
    });

    // Order matters (FK parents before children); each step also prunes removed rows.
    await syncRows(supabase, "course_chapters", chapters, "course_id", courseId);
    await syncRows(supabase, "course_modules", modules, "course_id", courseId);
    await syncRows(supabase, "course_module_resources", resources, "course_id", courseId);
    await syncRows(supabase, "course_revision_questions", revQuestions, "course_id", courseId);
    await syncRows(supabase, "course_revision_options", revOptions, "course_id", courseId);

    // 3) Quiz.
    if (!input.quiz) {
      const { error: qDelErr } = await supabase.from("course_quizzes").delete().eq("course_id", courseId);
      if (qDelErr) throw new Error(`course_quizzes: ${qDelErr.message}`);
    } else {
      const { data: quizRow, error: quizErr } = await supabase
        .from("course_quizzes")
        .upsert(
          {
            course_id: courseId,
            intro_copy: input.quiz.introCopy || null,
            pass_threshold: input.quiz.passThreshold,
          },
          { onConflict: "course_id" },
        )
        .select("id")
        .single();
      if (quizErr) throw new Error(quizErr.message);

      const quizQuestions: any[] = [];
      const quizOptions: any[] = [];
      input.quiz.questions.forEach((q, qi) => {
        if (!q.prompt.trim()) return;
        quizQuestions.push({
          id: q.id,
          course_id: courseId,
          quiz_id: quizRow.id,
          prompt: q.prompt.trim(),
          position: qi,
        });
        q.options
          .filter((o) => o.body.trim())
          .forEach((o, oi) => {
            quizOptions.push({
              id: o.id,
              course_id: courseId,
              question_id: q.id,
              body: o.body.trim(),
              explanation: o.explanation || null,
              is_correct: o.isCorrect,
              position: oi,
            });
          });
      });
      await syncRows(supabase, "course_quiz_questions", quizQuestions, "course_id", courseId);
      await syncRows(supabase, "course_quiz_options", quizOptions, "course_id", courseId);
    }

    // 4) Certificate config (one row per course).
    const cert = input.certificate;
    const { error: certErr } = await supabase.from("course_certificate_config").upsert(
      {
        course_id: courseId,
        signer1_name: cert.signer1Name || null,
        signer1_title: cert.signer1Title || null,
        signer2_name: cert.signer2Name || null,
        signer2_title: cert.signer2Title || null,
        footer_disclaimer: cert.footerDisclaimer || null,
      },
      { onConflict: "course_id" },
    );
    if (certErr) throw new Error(`course_certificate_config: ${certErr.message}`);

    // 5) Skills (small set; replace wholesale — no learner data attached here).
    const { error: skDelErr } = await supabase.from("course_skills").delete().eq("course_id", courseId);
    if (skDelErr) throw new Error(`course_skills: ${skDelErr.message}`);
    if (input.skillIds.length) {
      const { error: skInsErr } = await supabase.from("course_skills").insert(
        input.skillIds.map((skill_id, i) => ({ course_id: courseId, skill_id, position: i })),
      );
      if (skInsErr) throw new Error(`course_skills: ${skInsErr.message}`);
    }

    revalidateCourseLists(courseId);
    return { ok: true, id: courseId, slug: updated.slug };
  } catch (e: any) {
    return { ok: false, reason: "error", message: e?.message ?? "Save failed" };
  }
}

export async function deleteCourse(id: string): Promise<SaveResult> {
  const auth = await requireCourseAuthor();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;
  const { data: deleted, error } = await supabase.from("courses").delete().eq("id", id).select("id");
  if (error) {
    // e.g. "This course has learners — archive it instead of deleting" (0050)
    return { ok: false, reason: "error", message: error.message };
  }
  if (!deleted?.length) return { ok: false, reason: "forbidden" };
  revalidateCourseLists();
  return { ok: true, id };
}

// ---------------------------------------------------------------------------
// Bundles
// ---------------------------------------------------------------------------
export async function saveBundle(input: BundleInput): Promise<SaveResult> {
  const auth = await requirePlatformAdmin();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;
  const user = { id: auth.userId };

  let currentPublishedAt: string | null = null;
  if (input.id) {
    const { data: cur } = await supabase
      .from("course_bundles")
      .select("published_at")
      .eq("id", input.id)
      .maybeSingle();
    currentPublishedAt = (cur as any)?.published_at ?? null;
  }

  const row = {
    title: input.title.trim() || "Untitled path",
    summary: input.summary || null,
    description: input.description || null,
    cover_image_url: input.coverImageUrl || null,
    status: input.status,
    is_free: input.isFree,
    price_cents: input.isFree ? 0 : input.priceCents,
    compare_at_price_cents: input.compareAtPriceCents,
    is_featured: input.isFeatured,
    published_at: nextPublishedAt(input.status, currentPublishedAt),
  };

  let bundleId = input.id;
  if (!bundleId) {
    const { data, error } = await supabase
      .from("course_bundles")
      .insert({ ...row, slug: slugify(input.title, "path"), created_by: user.id })
      .select("id")
      .single();
    if (error) {
      const forbidden = /row-level security|policy/i.test(error.message);
      return { ok: false, reason: forbidden ? "forbidden" : "error", message: error.message };
    }
    bundleId = data.id;
  } else {
    const { data, error } = await supabase
      .from("course_bundles")
      .update(row)
      .eq("id", bundleId)
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, reason: "error", message: error.message };
    if (!data) return { ok: false, reason: "forbidden" };
  }

  const { error: itemsDelErr } = await supabase
    .from("course_bundle_items")
    .delete()
    .eq("bundle_id", bundleId);
  if (itemsDelErr) return { ok: false, reason: "error", message: itemsDelErr.message };
  if (input.courseIds.length) {
    const { error: itemsErr } = await supabase.from("course_bundle_items").insert(
      input.courseIds.map((course_id, i) => ({ bundle_id: bundleId, course_id, position: i })),
    );
    if (itemsErr) return { ok: false, reason: "error", message: itemsErr.message };
  }

  revalidatePath("/admin/courses/bundles");
  revalidatePath("/courses");
  return { ok: true, id: bundleId! };
}

export async function deleteBundle(id: string): Promise<SaveResult> {
  const auth = await requirePlatformAdmin();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;
  const { error } = await supabase.from("course_bundles").delete().eq("id", id);
  if (error) return { ok: false, reason: "error", message: error.message };
  revalidatePath("/admin/courses/bundles");
  return { ok: true, id };
}

// ---------------------------------------------------------------------------
// Org course review workflow (0050)
// ---------------------------------------------------------------------------
export type ReviewActionResult =
  | { ok: true }
  | { ok: false; message: string; /** Checklist labels still missing (submit only). */ missing?: string[] };

const fail = (message: string): ReviewActionResult => ({ ok: false, message });

/** Org author submits a draft (or a course with requested changes) for review.
 *  Saves the editor's current state first (so reviewers see the latest
 *  version), then re-checks the same checklist the editor shows. */
export async function submitCourseForReview(input: CourseEditorInput): Promise<ReviewActionResult> {
  const auth = await requireCourseAuthor();
  if (!auth.ok) return fail("You can't submit this course.");
  const { supabase } = auth;
  const courseId = input.id;

  const saved = await saveCourseStructure(input);
  if (!saved.ok) return fail(saved.message ?? "Could not save the course. Please try again.");

  const { data: owner } = await supabase.from("courses").select("org_id").eq("id", courseId).maybeSingle();
  const orgId = (owner as any)?.org_id as string | undefined;
  if (!orgId) return fail("Course not found.");
  const { data: agreed } = await supabase.rpc("org_has_current_agreement", { target_org: orgId });
  const missing = missingRequired(orgCourseReadiness(input, { agreementAccepted: agreed === true }));
  if (missing.length) {
    return {
      ok: false,
      message: `Saved. Finish ${missing.length} item${missing.length === 1 ? "" : "s"} on the checklist before submitting.`,
      missing: missing.map((m) => m.label),
    };
  }

  const { data: c } = await supabase
    .from("courses")
    .select("id, title, org_id, host_name, review_status, course_modules ( id )")
    .eq("id", courseId)
    .maybeSingle();
  if (!c || !(c as any).org_id) return fail("Course not found.");
  if (!((c as any).course_modules ?? []).length) {
    return fail("Add at least one chapter with a module before submitting.");
  }

  // Saving an edit to a LIVE course already queues it for re-review (0050
  // trigger), so "pending" here means our save did it: still notify admins.
  if ((c as any).review_status !== "pending") {
    const { data: updated, error } = await supabase
      .from("courses")
      .update({ review_status: "pending" })
      .eq("id", courseId)
      .select("review_status")
      .maybeSingle();
    if (error || (updated as any)?.review_status !== "pending") return fail("Could not submit. Please try again.");
  }

  await notifyAdmins("course.review_submitted", {
    org_name: (c as any).host_name ?? "An organization",
    course_title: (c as any).title,
  }, "/admin/courses/review");
  revalidateCourseLists(courseId);
  return { ok: true };
}

/** Org author pulls a pending submission back to keep editing. */
export async function withdrawCourseSubmission(courseId: string): Promise<ReviewActionResult> {
  const auth = await requireCourseAuthor();
  if (!auth.ok) return fail("You can't change this course.");
  const { data: updated, error } = await auth.supabase
    .from("courses")
    .update({ review_status: "none" })
    .eq("id", courseId)
    .eq("review_status", "pending")
    .eq("status", "draft") // a live course under re-review stays in the queue
    .select("id")
    .maybeSingle();
  if (error || !updated) return fail("Only a draft that is waiting for review can be withdrawn.");
  revalidateCourseLists(courseId);
  return { ok: true };
}

/** Admin approves: the course is published (or stays published after a re-review). */
export async function approveCourse(courseId: string): Promise<ReviewActionResult> {
  const auth = await requirePlatformAdmin();
  if (!auth.ok) return fail("Forbidden");
  const { supabase } = auth;
  const { data: c } = await supabase
    .from("courses")
    .select("title, slug, published_at, submitted_by, created_by, review_status, proposed_is_free, proposed_price_cents, proposed_compare_at_price_cents")
    .eq("id", courseId)
    .maybeSingle();
  if (!c) return fail("Course not found.");
  if ((c as any).review_status !== "pending") return fail("This course isn't waiting for review.");

  const now = new Date().toISOString();
  const { error } = await supabase
    .from("courses")
    .update({
      status: "published",
      review_status: "approved",
      review_note: null,
      reviewed_at: now,
      reviewed_by: auth.userId,
      published_at: (c as any).published_at ?? now,
      // An approved price change on a live course takes effect now.
      ...((c as any).proposed_is_free != null
        ? {
            is_free: (c as any).proposed_is_free,
            price_cents: (c as any).proposed_is_free ? 0 : (c as any).proposed_price_cents,
            compare_at_price_cents: (c as any).proposed_is_free ? null : (c as any).proposed_compare_at_price_cents,
            proposed_is_free: null,
            proposed_price_cents: null,
            proposed_compare_at_price_cents: null,
          }
        : {}),
    })
    .eq("id", courseId);
  if (error) return fail("Could not approve. Please try again.");

  const recipient = (c as any).submitted_by ?? (c as any).created_by;
  if (recipient) {
    await emitNotification({
      typeKey: "course.review_approved",
      userId: recipient,
      vars: { course_title: (c as any).title },
      link: `/courses/${(c as any).slug}`,
    });
  }
  revalidateCourseLists(courseId);
  return { ok: true };
}

/** Admin sends a course back with a note. A live course under re-review stays live;
 *  an admin can unpublish it from the editor if needed. */
export async function requestCourseChanges(courseId: string, note: string): Promise<ReviewActionResult> {
  const auth = await requirePlatformAdmin();
  if (!auth.ok) return fail("Forbidden");
  const trimmed = note.trim().slice(0, 2000);
  if (!trimmed) return fail("Add a note so the organization knows what to change.");
  const { supabase } = auth;
  const { data: c } = await supabase
    .from("courses")
    .select("title, submitted_by, created_by, review_status")
    .eq("id", courseId)
    .maybeSingle();
  if (!c) return fail("Course not found.");
  if ((c as any).review_status !== "pending") return fail("This course isn't waiting for review.");

  const { error } = await supabase
    .from("courses")
    .update({
      review_status: "changes_requested",
      review_note: trimmed,
      reviewed_at: new Date().toISOString(),
      reviewed_by: auth.userId,
    })
    .eq("id", courseId);
  if (error) return fail("Could not save. Please try again.");

  const recipient = (c as any).submitted_by ?? (c as any).created_by;
  if (recipient) {
    await emitNotification({
      typeKey: "course.review_changes",
      userId: recipient,
      vars: { course_title: (c as any).title, note: trimmed },
      link: `/manage/courses/${courseId}/edit`,
    });
  }
  revalidateCourseLists(courseId);
  return { ok: true };
}

/** Admin turns course authoring on/off for an organization. */
export async function setOrgCourseAuthoring(orgId: string, enabled: boolean): Promise<ReviewActionResult> {
  const auth = await requirePlatformAdmin();
  if (!auth.ok) return fail("Forbidden");
  const { data: org, error } = await auth.supabase
    .from("organizations")
    .update({ can_author_courses: enabled, course_author_enabled_at: enabled ? new Date().toISOString() : null })
    .eq("id", orgId)
    .select("name, owner_user_id")
    .maybeSingle();
  if (error || !org) return fail("Could not update the organization.");
  if (enabled) {
    await emitNotification({
      typeKey: "course.author_enabled",
      userId: (org as any).owner_user_id,
      vars: { org_name: (org as any).name },
      link: "/manage/courses",
    });
  }
  revalidatePath("/admin");
  revalidatePath("/manage/courses");
  return { ok: true };
}

/** Fan a notification out to every active platform admin (service role read). */
async function notifyAdmins(typeKey: string, vars: Record<string, string>, link: string) {
  const admin = createAdminClient();
  if (!admin) return;
  const { data } = await admin.from("profiles").select("id").eq("role", "admin").is("deactivated_at", null);
  await Promise.all((data ?? []).map((p: any) => emitNotification({ typeKey, userId: p.id, vars, link })));
}
