import "server-only";
import { createClient } from "@/lib/supabase/server";

/* Reporting over the course_sales ledger (0052). Amounts are in cents, net of
 * refunds; the platform fee uses the rate snapshotted on each sale. */

export interface CourseRevenueRow {
  courseId: string;
  title: string;
  slug: string;
  status: string;
  orgId: string | null;
  orgName: string | null;
  registrations: number;
  paidRegistrations: number;
  cancelledRegistrations: number;
  grossCents: number;
  refundedCents: number;
  netCents: number;
  /** TRC's take: the platform fee on org courses, everything on TRC's own. */
  commissionCents: number;
  orgShareCents: number;
}

export interface OrgBalanceRow {
  orgId: string;
  orgName: string;
  commissionPct: number;
  courses: number;
  registrations: number;
  paidRegistrations: number;
  grossCents: number;
  refundedCents: number;
  netCents: number;
  commissionCents: number;
  orgShareCents: number;
  paidOutCents: number;
  balanceCents: number;
}

const n = (v: unknown) => Number(v ?? 0);

/** Admin: registrations + money for every course (TRC's and each org's). */
export async function getCourseRevenue(): Promise<CourseRevenueRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_course_revenue");
  if (error) {
    console.error("[revenue] admin_course_revenue failed:", error.message);
    return [];
  }
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    courseId: r.course_id as string,
    title: r.title as string,
    slug: r.slug as string,
    status: r.status as string,
    orgId: (r.org_id as string) ?? null,
    orgName: (r.org_name as string) ?? null,
    registrations: n(r.registrations),
    paidRegistrations: n(r.paid_registrations),
    cancelledRegistrations: n(r.cancelled_registrations),
    grossCents: n(r.gross_cents),
    refundedCents: n(r.refunded_cents),
    netCents: n(r.net_cents),
    commissionCents: n(r.commission_cents),
    orgShareCents: n(r.org_share_cents),
  }));
}

/** Admin: per-organization totals, payouts and balance owed. */
export async function getOrgBalances(): Promise<OrgBalanceRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_org_balances");
  if (error) {
    console.error("[revenue] admin_org_balances failed:", error.message);
    return [];
  }
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    orgId: r.org_id as string,
    orgName: r.org_name as string,
    commissionPct: n(r.commission_pct),
    courses: n(r.courses),
    registrations: n(r.registrations),
    paidRegistrations: n(r.paid_registrations),
    grossCents: n(r.gross_cents),
    refundedCents: n(r.refunded_cents),
    netCents: n(r.net_cents),
    commissionCents: n(r.commission_cents),
    orgShareCents: n(r.org_share_cents),
    paidOutCents: n(r.paid_out_cents),
    balanceCents: n(r.balance_cents),
  }));
}

export interface OrgEarnings {
  orgId: string;
  commissionPct: number;
  paidRegistrations: number;
  orgShareCents: number;
  paidOutCents: number;
  courses: { courseId: string; title: string; registrations: number; paidRegistrations: number; netCents: number; orgShareCents: number }[];
}

/** An org's own earnings (its owners/admins; RPC checks). */
export async function getOrgEarnings(orgId: string): Promise<OrgEarnings | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("org_course_earnings", { target_org: orgId });
  if (error || !data) return null;
  const d = data as {
    commissionPct: number;
    paidOutCents: number;
    courses: { courseId: string; title: string; registrations: number; paidRegistrations: number; netCents: number; orgShareCents: number }[];
  };
  const courses = (d.courses ?? []).map((c) => ({
    courseId: c.courseId,
    title: c.title,
    registrations: n(c.registrations),
    paidRegistrations: n(c.paidRegistrations),
    netCents: n(c.netCents),
    orgShareCents: n(c.orgShareCents),
  }));
  return {
    orgId,
    commissionPct: n(d.commissionPct),
    paidOutCents: n(d.paidOutCents),
    paidRegistrations: courses.reduce((a, c) => a + c.paidRegistrations, 0),
    orgShareCents: courses.reduce((a, c) => a + c.orgShareCents, 0),
    courses,
  };
}
