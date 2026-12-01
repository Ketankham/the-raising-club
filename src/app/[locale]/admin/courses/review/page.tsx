import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireAdmin } from "@/lib/guards";
import { listManagedCourses } from "@/lib/courses/admin";
import { ReviewActions } from "@/components/courses/admin/review-actions";

function formatUsd(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

function when(s: string | null) {
  return s ? new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—";
}

/** Org-authored courses waiting for a platform admin's review (0050). */
export default async function CourseReviewPage() {
  await requireAdmin();
  const queue = await listManagedCourses({ pendingOnly: true });

  return (
    <div className="mx-auto max-w-4xl">
      <Link href="/admin/courses" className="mb-4 inline-flex items-center gap-1.5 text-sm font-semibold text-ink-soft hover:text-ink">
        <ArrowLeft size={16} /> Back to courses
      </Link>
      <h1 className="font-display text-2xl font-bold text-ink">Course reviews</h1>
      <p className="mb-6 text-sm text-ink-soft">
        Courses from organizations. Approving publishes the course; edits to a live course stay live while they wait here.
      </p>

      {queue.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-ink/15 bg-white/50 p-12 text-center">
          <p className="font-display text-lg font-bold text-ink">Nothing to review</p>
          <p className="mt-1 text-sm text-ink-soft">New submissions will appear here.</p>
        </div>
      ) : (
        <ul className="space-y-4">
          {queue.map((c) => (
            <li key={c.id} className="rounded-2xl border border-black/5 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-display text-lg font-bold text-ink">{c.title}</p>
                  <p className="mt-0.5 text-sm text-ink-soft">
                    {c.hostName ?? "Organization"} · submitted {when(c.submittedAt)} ·{" "}
                    {c.status === "published" ? "edits to a live course" : "new course"} ·{" "}
                    {c.audience === "org_members" ? "members only" : "public catalog"} · {c.moduleCount} modules ·{" "}
                    {c.isFree ? "free" : formatUsd(c.priceCents)}
                    {c.proposedIsFree != null && (
                      <span className="font-semibold text-ink">
                        {" "}→ price change to {c.proposedIsFree ? "free" : formatUsd(c.proposedPriceCents ?? 0)}
                      </span>
                    )}
                  </p>
                </div>
                <div className="flex shrink-0 gap-3 text-sm font-semibold">
                  <a href={`/admin/courses/${c.id}/preview`} target="_blank" rel="noopener noreferrer" className="text-[#5f7d3a] hover:underline">
                    Preview
                  </a>
                  <Link href={`/admin/courses/${c.id}/edit`} className="text-primary hover:underline">Open in editor</Link>
                </div>
              </div>
              <div className="mt-4">
                <ReviewActions courseId={c.id} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
