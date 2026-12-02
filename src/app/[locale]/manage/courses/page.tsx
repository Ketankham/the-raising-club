import Link from "next/link";
import { BookPlus } from "lucide-react";
import { requireOrgManagerForCourses } from "@/lib/guards";
import { RequestAuthoring } from "@/components/courses/admin/request-authoring";
import { listManagedCourses } from "@/lib/courses/admin";
import { getAgreementStatus } from "@/lib/courses/agreement";
import { getOrgEarnings } from "@/lib/courses/revenue";
import { AgreementGate } from "@/components/courses/admin/agreement-gate";

const REVIEW_LABEL: Record<string, { text: string; cls: string }> = {
  none: { text: "Not submitted", cls: "bg-lavender" },
  pending: { text: "In review", cls: "bg-yellow/70" },
  approved: { text: "Approved", cls: "bg-sage" },
  changes_requested: { text: "Changes requested", cls: "bg-pink" },
};

const STATUS_LABEL: Record<string, string> = { draft: "Draft", published: "Live", archived: "Archived" };

/** Org authors: their organization's courses. */
export default async function ManageCoursesPage() {
  const { orgs, allOrgs } = await requireOrgManagerForCourses();

  if (orgs.length === 0) {
    const org = allOrgs[0];
    return (
      <div className="mx-auto max-w-5xl">
        <h1 className="mb-6 font-display text-2xl font-bold text-ink">Courses</h1>
        <RequestAuthoring
          orgId={org.id}
          orgName={org.name}
          requested={org.requestedRecently}
        />
      </div>
    );
  }

  const [courses, statuses, earnings] = await Promise.all([
    listManagedCourses({ orgIds: orgs.map((o) => o.id) }),
    Promise.all(orgs.map((o) => getAgreementStatus(o.id))),
    Promise.all(orgs.map((o) => getOrgEarnings(o.id))),
  ]);
  const pending = orgs
    .map((o, i) => ({ org: o, status: statuses[i] }))
    .filter((x) => !x.status.accepted && x.status.agreement);
  const canCreate = pending.length < orgs.length;
  const shown = earnings.filter((e): e is NonNullable<typeof e> => !!e && (e.paidRegistrations > 0 || e.paidOutCents !== 0));

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold text-ink">Courses</h1>
          <p className="text-sm text-ink-soft">
            Create courses for {orgs.length === 1 ? orgs[0].name : "your organizations"}. Our team reviews each one before it goes live.
          </p>
        </div>
        {canCreate && (
          <Link
            href="/manage/courses/new"
            className="inline-flex items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white hover:bg-primary/90"
          >
            <BookPlus size={16} /> Create course
          </Link>
        )}
      </div>

      {pending.map(({ org, status }) => (
        <AgreementGate
          key={org.id}
          orgId={org.id}
          orgName={org.name}
          agreement={status.agreement!}
          commissionPct={status.commissionPct}
          isOwner={status.isOwner}
          latest={status.latest}
        />
      ))}

      {shown.map((e) => (
        <section key={e.orgId} aria-label="Earnings" className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Paid enrollments" value={String(e.paidRegistrations)} />
          <Stat label={`Your share (after ${e.commissionPct}% fee, net of refunds)`} value={formatUsd(e.orgShareCents)} />
          <Stat label="Paid out to you" value={formatUsd(e.paidOutCents)} />
          <Stat label="Balance owed to you" value={formatUsd(e.orgShareCents - e.paidOutCents)} highlight />
        </section>
      ))}

      {courses.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-ink/15 bg-white/50 p-12 text-center">
          <p className="font-display text-lg font-bold text-ink">No courses yet</p>
          <p className="mt-1 text-sm text-ink-soft">Create your first course — it stays a private draft until you submit it.</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-black/5 bg-white shadow-sm">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-cream/60 text-left text-xs font-semibold uppercase text-ink-soft">
              <tr>
                <th className="px-4 py-3">Course</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Review</th>
                <th className="px-4 py-3">Audience</th>
                <th className="px-4 py-3">Learners</th>
                <th className="px-4 py-3">Price</th>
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
                    <td className="px-4 py-3 text-ink-soft">
                      {c.isFree ? "Free" : formatUsd(c.priceCents)}
                      {c.proposedIsFree != null && (
                        <span className="block text-xs">→ {c.proposedIsFree ? "Free" : formatUsd(c.proposedPriceCents ?? 0)} pending</span>
                      )}
                    </td>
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

function formatUsd(cents: number) {
  return "$" + (cents / 100).toFixed(2);
}

function Stat({ label, value, highlight = false }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className={highlight ? "rounded-2xl bg-sage p-4" : "rounded-2xl bg-white p-4 shadow-sm ring-1 ring-black/5"}>
      <p className="text-xs text-ink-soft">{label}</p>
      <p className="font-display text-xl font-bold text-ink">{value}</p>
    </div>
  );
}
