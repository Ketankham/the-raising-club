// What an org course needs before it can be submitted for review.
// Pure + shared: the editor shows it as a checklist, and the submit server
// action re-checks the same rules so the button can't be bypassed.
import type { CourseEditorInput } from "./types";

export type ReadinessTab = "details" | "curriculum" | "quiz";

export interface ReadinessItem {
  id: string;
  label: string;
  ok: boolean;
  /** Required items block submission; the rest are suggestions. */
  required: boolean;
  /** What's missing, in words (e.g. "Chapter 2 › Module 1"). */
  detail?: string;
  /** Where to fix it. */
  tab: ReadinessTab;
  field?: string;
  chapterId?: string;
  moduleId?: string;
}

export const ORG_MIN_PRICE_CENTS = 500;
export const ORG_MAX_PRICE_CENTS = 50000;

/** Text of a rich-text body, or true when it holds media (image/embed). */
function hasBodyContent(html: string): boolean {
  if (!html) return false;
  if (/<(img|iframe|video)\b/i.test(html)) return true;
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").trim().length > 0;
}

const filled = (s: string | null | undefined) => !!s && s.trim().length > 0;

/** Lists the first few offenders: "Chapter 1 › Module 2, Chapter 3 › Module 1 and 2 more". */
function listOf(names: string[], max = 3): string {
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

export function orgCourseReadiness(
  c: CourseEditorInput,
  opts: { agreementAccepted: boolean },
): ReadinessItem[] {
  const items: ReadinessItem[] = [];
  const add = (i: ReadinessItem) => items.push(i);

  // --- Course details -------------------------------------------------------
  const title = c.title.trim();
  add({ id: "title", label: "Course title", ok: !!title && title.toLowerCase() !== "untitled course", required: true, tab: "details", field: "title" });
  add({ id: "summary", label: "Summary (shown on the course card)", ok: filled(c.summary), required: true, tab: "details", field: "summary" });
  add({ id: "description", label: "Description (shown on the course page)", ok: filled(c.description), required: true, tab: "details", field: "description" });
  add({ id: "cover", label: "Cover image", ok: /^https:\/\//i.test(c.coverImageUrl.trim()), required: true, tab: "details", field: "cover", detail: c.coverImageUrl.trim() && !/^https:\/\//i.test(c.coverImageUrl.trim()) ? "Use a full link starting with https://" : undefined });

  // Members-only courses are always free (saveCourseStructure forces it).
  const isFree = c.audience === "org_members" ? true : c.isFree;
  const priceOk = isFree || (c.priceCents >= ORG_MIN_PRICE_CENTS && c.priceCents <= ORG_MAX_PRICE_CENTS);
  add({ id: "price", label: "Price: free, or between $5 and $500", ok: priceOk, required: true, tab: "details", field: "price" });
  if (!isFree) {
    add({
      id: "agreement",
      label: "Course Partner Agreement accepted (needed for paid courses)",
      ok: opts.agreementAccepted,
      required: true,
      tab: "details",
      field: "price",
      detail: opts.agreementAccepted ? undefined : "Your organization's owner accepts it on the Courses page, or make the course free.",
    });
  }

  // --- Curriculum -----------------------------------------------------------
  const modules = c.chapters.flatMap((ch, ci) =>
    ch.modules.map((m, mi) => ({ m, ch, name: `Chapter ${ci + 1} › Module ${mi + 1}` })),
  );
  const firstChapter = c.chapters[0];
  add({
    id: "has-module",
    label: "At least one chapter with a module",
    ok: modules.length > 0,
    required: true,
    tab: "curriculum",
    chapterId: firstChapter?.id,
  });

  const untitledChapters = c.chapters
    .map((ch, ci) => ({ ch, name: `Chapter ${ci + 1}` }))
    .filter((x) => !filled(x.ch.title));
  const emptyChapters = c.chapters
    .map((ch, ci) => ({ ch, name: `Chapter ${ci + 1}` }))
    .filter((x) => x.ch.modules.length === 0);
  if (c.chapters.length) {
    add({
      id: "chapter-titles",
      label: "Every chapter has a title",
      ok: untitledChapters.length === 0,
      required: true,
      tab: "curriculum",
      detail: untitledChapters.length ? `Missing: ${listOf(untitledChapters.map((x) => x.name))}` : undefined,
      chapterId: untitledChapters[0]?.ch.id,
    });
    add({
      id: "chapter-modules",
      label: "Every chapter has at least one module",
      ok: emptyChapters.length === 0,
      required: true,
      tab: "curriculum",
      detail: emptyChapters.length ? `Empty: ${listOf(emptyChapters.map((x) => x.name))}` : undefined,
      chapterId: emptyChapters[0]?.ch.id,
    });
  }

  if (modules.length) {
    const untitled = modules.filter((x) => !filled(x.m.title));
    add({
      id: "module-titles",
      label: "Every module has a title",
      ok: untitled.length === 0,
      required: true,
      tab: "curriculum",
      detail: untitled.length ? `Missing: ${listOf(untitled.map((x) => x.name))}` : undefined,
      chapterId: untitled[0]?.ch.id,
      moduleId: untitled[0]?.m.id,
    });
    const empty = modules.filter(
      (x) =>
        !hasBodyContent(x.m.body) &&
        !filled(x.m.videoUrl) &&
        !x.m.resources.some((r) => filled(r.url) || !!r.filePath),
    );
    add({
      id: "module-content",
      label: "Every module has content (text, a video or a resource)",
      ok: empty.length === 0,
      required: true,
      tab: "curriculum",
      detail: empty.length ? `Empty: ${listOf(empty.map((x) => x.name))}` : undefined,
      chapterId: empty[0]?.ch.id,
      moduleId: empty[0]?.m.id,
    });
  }

  // --- Quiz (optional, but complete if added) -------------------------------
  if (c.quiz) {
    const qs = c.quiz.questions;
    const broken = qs
      .map((q, qi) => ({ q, name: `Question ${qi + 1}` }))
      .filter(({ q }) => {
        const opts = q.options.filter((o) => filled(o.body));
        return !filled(q.prompt) || opts.length < 2 || opts.filter((o) => o.isCorrect).length !== 1;
      });
    add({
      id: "quiz",
      label: "Quiz is complete (each question has text, 2+ answers and one marked correct)",
      ok: qs.length > 0 && broken.length === 0,
      required: true,
      tab: "quiz",
      detail: qs.length === 0
        ? "Add a question, or remove the quiz."
        : broken.length
          ? `Check: ${listOf(broken.map((x) => x.name))}`
          : undefined,
    });
  }

  // --- Suggestions (don't block) --------------------------------------------
  add({ id: "category", label: "Category", ok: !!c.categoryId, required: false, tab: "details", field: "category" });
  add({ id: "care-type", label: "Care type", ok: !!c.careType, required: false, tab: "details", field: "category" });
  add({ id: "minutes", label: "Estimated learning time", ok: !!c.estimatedLearningMinutes, required: false, tab: "details", field: "minutes" });
  add({ id: "skills", label: "Skills learners earn", ok: c.skillIds.length > 0, required: false, tab: "details", field: "skills" });

  return items;
}

export const missingRequired = (items: ReadinessItem[]) => items.filter((i) => i.required && !i.ok);
