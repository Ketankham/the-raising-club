"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";

type Result = { ok: true } | { ok: false; error: string };

/** Admin records a manual payout (or a negative adjustment) to an organization. */
export async function recordOrgPayout(input: {
  orgId: string;
  amountDollars: number;
  paidOn: string;
  reference: string;
  notes: string;
}): Promise<Result> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Please sign in." };
  const { data: me } = await supabase.from("profiles").select("role, deactivated_at").eq("id", user.id).maybeSingle();
  if (me?.role !== "admin" || me.deactivated_at) return { ok: false, error: "Forbidden" };

  const cents = Math.round(Number(input.amountDollars) * 100);
  if (!Number.isFinite(cents) || cents === 0 || Math.abs(cents) > 100_000_000) {
    return { ok: false, error: "Enter a non-zero amount." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn)) return { ok: false, error: "Enter the payment date." };

  const { error } = await supabase.from("org_payouts").insert({
    org_id: input.orgId,
    amount_cents: cents,
    paid_on: input.paidOn,
    reference: input.reference.trim().slice(0, 200) || null,
    notes: input.notes.trim().slice(0, 1000) || null,
    created_by: user.id,
  });
  if (error) return { ok: false, error: "Could not record the payout." };
  revalidatePath("/admin/courses/revenue");
  revalidatePath("/manage/courses");
  return { ok: true };
}
