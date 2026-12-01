"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { setOrgCommission } from "@/lib/courses/agreement-actions";

export interface AcceptanceSummary {
  version: string;
  commissionPct: number;
  acceptedAt: string;
  acceptedByName: string | null;
  acceptedByEmail: string | null;
  ipAddress: string | null;
}

/** Admin: platform fee for an org + its Course Partner Agreement acceptance. */
export function OrgCommissionEditor({
  orgId,
  initialPct,
  accepted,
  latest,
}: {
  orgId: string;
  initialPct: number;
  accepted: boolean;
  latest: AcceptanceSummary | null;
}) {
  const router = useRouter();
  const [pct, setPct] = useState(String(initialPct));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, start] = useTransition();
  const changed = Number(pct) !== initialPct;

  const save = () =>
    start(async () => {
      setError(null);
      setSaved(false);
      const res = await setOrgCommission(orgId, Number(pct));
      if (!res.ok) return setError(res.error);
      setSaved(true);
      router.refresh();
    });

  return (
    <div className="mt-5 space-y-3 border-t border-ink/10 pt-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="block">
          <span className="mb-1 block text-sm font-semibold text-ink">Platform fee</span>
          <span className="relative block">
            <input
              type="number"
              min={0}
              max={100}
              step="0.5"
              value={pct}
              onChange={(e) => setPct(e.target.value)}
              className="w-28 rounded-xl border border-ink/15 bg-white px-3 py-2 pr-7 text-sm text-ink focus:border-primary focus:outline-none"
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-soft">%</span>
          </span>
        </label>
        <button
          type="button"
          onClick={save}
          disabled={!changed || pending}
          className="rounded-full bg-primary px-5 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {pending ? "Saving…" : "Save fee"}
        </button>
        {saved && <span className="text-sm font-medium text-[#5f7d3a]">Saved — the owner must accept again.</span>}
      </div>
      {changed && (
        <p className="text-xs text-ink-soft">
          Changing the fee asks the owner to accept the Course Partner Agreement again. Until they do, the organization can&apos;t create
          courses, set prices or sell paid courses. Past sales keep the fee they were sold at.
        </p>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}

      <div className="rounded-xl bg-cream/60 p-3 text-sm">
        <p className="font-semibold text-ink">Course Partner Agreement: {accepted ? "accepted" : "not accepted"}</p>
        {latest ? (
          <p className="mt-0.5 text-xs text-ink-soft">
            Last accepted version {latest.version} at {latest.commissionPct}% by {latest.acceptedByName ?? "—"}
            {latest.acceptedByEmail ? ` (${latest.acceptedByEmail})` : ""} on {new Date(latest.acceptedAt).toLocaleString("en-US")}
            {latest.ipAddress ? ` · IP ${latest.ipAddress}` : ""}
          </p>
        ) : (
          <p className="mt-0.5 text-xs text-ink-soft">The owner hasn&apos;t accepted the agreement yet.</p>
        )}
      </div>
    </div>
  );
}
