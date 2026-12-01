import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireAdmin } from "@/lib/guards";
import { getCourseRevenue, getOrgBalances, type CourseRevenueRow } from "@/lib/courses/revenue";
import { getAgreementStatus } from "@/lib/courses/agreement";
import { PayoutForm } from "@/components/courses/admin/payout-form";

function usd(cents: number) {
  const sign = cents < 0 ? "-" : "";
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const th = "px-3 py-2.5 text-left text-xs font-semibold uppercase text-ink-soft";
const td = "px-3 py-2.5 text-ink-soft";

/** Registrations + money per course, per organization, and what TRC owes each org. */
export default async function CourseRevenuePage() {
  await requireAdmin();
  const [courses, orgs] = await Promise.all([getCourseRevenue(), getOrgBalances()]);
  const agreements = await Promise.all(orgs.map((o) => getAgreementStatus(o.orgId)));

  const totals = courses.reduce(
    (t, c) => ({
      gross: t.gross + c.grossCents,
      refunded: t.refunded + c.refundedCents,
      trc: t.trc + c.commissionCents,
      registrations: t.registrations + c.registrations,
    }),
    { gross: 0, refunded: 0, trc: 0, registrations: 0 },
  );
  const owed = orgs.reduce((s, o) => s + Math.max(0, o.balanceCents), 0);

  // Group courses: TRC's own first, then each organization.
  const groups = new Map<string, { name: string; rows: CourseRevenueRow[] }>();
  for (const c of courses) {
    const key = c.orgId ?? "trc";
    if (!groups.has(key)) groups.set(key, { name: c.orgName ?? "The Raising Club", rows: [] });
    groups.get(key)!.rows.push(c);
  }

  return (
    <div className="mx-auto max-w-6xl">
      <Link href="/admin/courses" className="mb-4 inline-flex items-center gap-1.5 text-sm font-semibold text-ink-soft hover:text-ink">
        <ArrowLeft size={16} /> Back to courses
      </Link>
      <h1 className="font-display text-2xl font-bold text-ink">Course revenue</h1>
      <p className="mb-6 text-sm text-ink-soft">
        Registrations and money collected per course and per organization. Amounts are in USD, net of refunds where noted; the platform fee uses the rate in
        force when each sale was paid.
      </p>

      <div className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Registrations (active)" value={totals.registrations.toLocaleString("en-US")} />
        <Stat label="Collected (gross)" value={usd(totals.gross)} />
        <Stat label="Refunded" value={usd(totals.refunded)} />
        <Stat label="Owed to organizations" value={usd(owed)} highlight />
      </div>

      <h2 className="mb-3 font-display text-lg font-bold text-ink">Organizations</h2>
      {orgs.length === 0 ? (
        <p className="mb-8 rounded-2xl border border-dashed border-ink/15 bg-white/50 p-8 text-center text-sm text-ink-soft">
          No organizations can author courses yet.
        </p>
      ) : (
        <div className="mb-10 overflow-x-auto rounded-2xl border border-black/5 bg-white shadow-sm">
          <table className="w-full min-w-[980px] text-sm">
            <thead className="bg-cream/60">
              <tr>
                <th className={th}>Organization</th>
                <th className={th}>Agreement</th>
                <th className={th}>Fee</th>
                <th className={th}>Registrations</th>
                <th className={th}>Paid</th>
                <th className={th}>Net collected</th>
                <th className={th}>TRC fee</th>
                <th className={th}>Org share</th>
                <th className={th}>Paid out</th>
                <th className={th}>Balance</th>
                <th className={th}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5 align-top">
              {orgs.map((o, i) => {
                const a = agreements[i];
                return (
                  <tr key={o.orgId}>
                    <td className="px-3 py-2.5 font-semibold text-ink">{o.orgName}</td>
                    <td className={td}>
                      {a.accepted ? (
                        <span title={a.latest ? `${a.latest.acceptedByName ?? ""} · IP ${a.latest.ipAddress ?? "—"}` : undefined}>
                          Accepted {a.latest ? new Date(a.latest.acceptedAt).toLocaleDateString("en-US") : ""}
                        </span>
                      ) : (
                        <span className="font-semibold text-[#9a4a16]">Not accepted</span>
                      )}
                    </td>
                    <td className={td}>{o.commissionPct}%</td>
                    <td className={td}>{o.registrations}</td>
                    <td className={td}>{o.paidRegistrations}</td>
                    <td className={td}>{usd(o.netCents)}</td>
                    <td className={td}>{usd(o.commissionCents)}</td>
                    <td className={td}>{usd(o.orgShareCents)}</td>
                    <td className={td}>{usd(o.paidOutCents)}</td>
                    <td className={`px-3 py-2.5 font-semibold ${o.balanceCents < 0 ? "text-[#9a4a16]" : "text-ink"}`}>{usd(o.balanceCents)}</td>
                    <td className="px-3 py-2.5 text-right">
                      <PayoutForm orgId={o.orgId} orgName={o.orgName} balanceCents={o.balanceCents} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <h2 className="mb-3 font-display text-lg font-bold text-ink">Courses</h2>
      <div className="space-y-6">
        {[...groups.entries()].map(([key, g]) => (
          <section key={key} aria-label={g.name} className="overflow-x-auto rounded-2xl border border-black/5 bg-white shadow-sm">
            <p className="border-b border-black/5 bg-cream/40 px-3 py-2.5 font-display font-bold text-ink">{g.name}</p>
            <table className="w-full min-w-[900px] text-sm">
              <thead>
                <tr>
                  <th className={th}>Course</th>
                  <th className={th}>Status</th>
                  <th className={th}>Registered</th>
                  <th className={th}>Paid</th>
                  <th className={th}>Cancelled</th>
                  <th className={th}>Gross</th>
                  <th className={th}>Refunded</th>
                  <th className={th}>{key === "trc" ? "TRC revenue" : "TRC fee"}</th>
                  {key !== "trc" && <th className={th}>Org share</th>}
                  <th className={th}></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/5">
                {g.rows.map((c) => (
                  <tr key={c.courseId}>
                    <td className="px-3 py-2.5 font-semibold text-ink">{c.title}</td>
                    <td className={td}>{c.status}</td>
                    <td className={td}>{c.registrations}</td>
                    <td className={td}>{c.paidRegistrations}</td>
                    <td className={td}>{c.cancelledRegistrations}</td>
                    <td className={td}>{usd(c.grossCents)}</td>
                    <td className={td}>{usd(c.refundedCents)}</td>
                    <td className={td}>{usd(c.commissionCents)}</td>
                    {key !== "trc" && <td className={td}>{usd(c.orgShareCents)}</td>}
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <Link href={`/admin/courses/${c.courseId}/enrollees`} className="font-semibold text-primary hover:underline">
                        Registered users
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value, highlight = false }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className={highlight ? "rounded-2xl bg-sage p-4" : "rounded-2xl bg-white p-4 shadow-sm ring-1 ring-black/5"}>
      <p className="text-xs text-ink-soft">{label}</p>
      <p className="font-display text-xl font-bold text-ink">{value}</p>
    </div>
  );
}
