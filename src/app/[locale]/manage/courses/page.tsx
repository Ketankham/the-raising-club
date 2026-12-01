import Link from "next/link";
import { BookPlus } from "lucide-react";
import { requireOrgCourseAuthor } from "@/lib/guards";
import { listManagedCourses } from "@/lib/courses/admin";

const REVIEW_LABEL: Record<string, { text: string; cls: string }> = {
  none: { text: "Not submitted", cls: "bg-lavender" },
  pending: { text: "In review", cls: "bg-yellow/70" },
  approved: { text: "Approved", cls: "bg-sage" },
  changes_requested: { text: "Changes requested", cls: "bg-pink" },
};

const STATUS_LABEL: Record<string, string> = { draft: "Draft", published: "Live", archived: "Archived" };

/** Org authors: their organization's courses. */
export default async function ManageCoursesPage() {
  const { orgs } = await requireOrgCourseAuthor();
  const courses = await listManagedCourses({ orgIds: orgs.map((o) => o.id) });

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold text-ink">Courses</h1>
          <p className="text-sm text-ink-soft">
            Create courses for {orgs.length === 1 ? orgs[0].name : "your organizations"}. Our team reviews each one before it goes live.
          </p>
        </div>
        <Link
          href="/manage/courses/new"
          className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white hover:bg-primary/90"
        >
          <BookPlus size={16} /> Create course
        </Link>
      </div>

      {courses.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-ink/15 bg-white/50 p-12 text-center">
          <p className="font-display text-lg font-bold text-ink">No courses yet</p>
          <p className="mt-1 text-sm text-ink-soft">Create your first course — it stays a private draft until you submit it.</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-black/5 bg-white shadow-sm">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-cream/60 text-left text-xs font-semibold uppercase text-ink-soft">
              <tr>
                <th className="px-4 py-3">Course</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Review</th>
                <th className="px-4 py-3">Audience</th>
                <th className="px-4 py-3">Learners</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5">
              {courses.map((c) => {
                const r = REVIEW_LABEL[c.reviewStatus] ?? REVIEW_LABEL.none;
                return (
                  <tr key={c.id} className="hover:bg-cream/40">
                    <td className="px-4 py-3 font-semibold text-ink">{c.title}</td>
                    <td className="px-4 py-3 text-ink-soft">{STATUS_LABEL[c.status] ?? c.status}</td>
                    <td className="px-4 py-3">
                      <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold text-ink ${r.cls}`}>{r.text}</span>
                    </td>
                    <td className="px-4 py-3 text-ink-soft">{c.audience === "org_members" ? "Members only" : "Public"}</td>
                    <td className="px-4 py-3 text-ink-soft">{c.enrollmentCount}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      <Link href={`/courses/${c.slug}`} className="font-semibold text-[#5f7d3a] hover:underline">Preview</Link>
                      <span className="mx-2 text-ink-soft/40">·</span>
                      <Link href={`/manage/courses/${c.id}/edit`} className="font-semibold text-primary hover:underline">Edit</Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
