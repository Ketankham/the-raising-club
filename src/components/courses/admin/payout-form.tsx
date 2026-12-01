"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { recordOrgPayout } from "@/lib/courses/payout-actions";

const inputCls =
  "w-full rounded-xl border border-ink/15 bg-white px-3 py-2 text-sm text-ink focus:border-primary focus:outline-none";

/** Inline "Record payout" for one organization (admin). */
export function PayoutForm({ orgId, orgName, balanceCents }: { orgId: string; orgName: string; balanceCents: number }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(balanceCents > 0 ? (balanceCents / 100).toFixed(2) : "");
  const [paidOn, setPaidOn] = useState(() => new Date().toISOString().slice(0, 10));
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="text-sm font-semibold text-primary hover:underline">
        Record payout
      </button>
    );
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    start(async () => {
      setError(null);
      const res = await recordOrgPayout({ orgId, amountDollars: Number(amount), paidOn, reference, notes });
      if (!res.ok) return setError(res.error);
      setOpen(false);
      router.refresh();
    });
  };

  return (
    <form onSubmit={submit} className="mt-2 grid gap-2 rounded-xl bg-cream/60 p-3 text-left sm:grid-cols-2">
      <p className="text-xs font-semibold text-ink sm:col-span-2">Payout to {orgName}</p>
      <label className="block text-xs text-ink-soft">
        Amount (USD)
        <input type="number" step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} className={inputCls} />
      </label>
      <label className="block text-xs text-ink-soft">
        Paid on
        <input type="date" required value={paidOn} onChange={(e) => setPaidOn(e.target.value)} className={inputCls} />
      </label>
      <label className="block text-xs text-ink-soft">
        Reference (transfer ID)
        <input value={reference} onChange={(e) => setReference(e.target.value)} className={inputCls} />
      </label>
      <label className="block text-xs text-ink-soft">
        Notes
        <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
      </label>
      {error && <p className="text-xs text-red-600 sm:col-span-2">{error}</p>}
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" disabled={pending} className="rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-60">
          {pending ? "Saving…" : "Save payout"}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded-full px-4 py-2 text-sm font-semibold text-ink-soft hover:text-ink">
          Cancel
        </button>
      </div>
      <p className="text-xs text-ink-soft sm:col-span-2">Use a negative amount to record a clawback or correction.</p>
    </form>
  );
}
