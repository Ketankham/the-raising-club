"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { acceptPartnerAgreement } from "@/lib/courses/agreement-actions";
import type { AgreementAcceptance, PartnerAgreement } from "@/lib/courses/agreement";

/** Click-through Course Partner Agreement. Only the org owner can accept. */
export function AgreementGate({
  orgId,
  orgName,
  agreement,
  commissionPct,
  isOwner,
  latest,
}: {
  orgId: string;
  orgName: string;
  agreement: PartnerAgreement;
  commissionPct: number;
  isOwner: boolean;
  latest: AgreementAcceptance | null;
}) {
  const router = useRouter();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const reason = !latest
    ? `Before ${orgName} can create or sell courses, its owner needs to accept the agreement below.`
    : latest.version !== agreement.version
      ? "The Course Partner Agreement has been updated. Please review and accept the new version to keep creating and selling courses."
      : `Your platform fee has changed to ${commissionPct}%. Please review and accept to keep creating and selling courses.`;

  const accept = () =>
    start(async () => {
      setError(null);
      const res = await acceptPartnerAgreement({ orgId, version: agreement.version, commissionPct });
      if (!res.ok) setError(res.error);
      else router.refresh();
    });

  return (
    <section aria-labelledby="agreement-title" className="mb-8 rounded-2xl border border-black/5 bg-white p-5 shadow-sm sm:p-6">
      <h2 id="agreement-title" className="font-display text-xl font-bold text-ink">{agreement.title}</h2>
      <p className="mt-1 text-sm text-ink-soft">{reason}</p>

      <div className="mt-4 grid gap-3 rounded-xl bg-cream/70 p-4 text-sm text-ink sm:grid-cols-3">
        <p><span className="block text-xs text-ink-soft">Platform fee</span><span className="font-semibold">{commissionPct}% of each sale</span></p>
        <p><span className="block text-xs text-ink-soft">You receive</span><span className="font-semibold">{100 - commissionPct}%, paid out by our team</span></p>
        <p><span className="block text-xs text-ink-soft">Version</span><span className="font-semibold">{agreement.version}</span></p>
      </div>

      <div
        tabIndex={0}
        aria-label="Agreement text"
        className="mt-4 max-h-80 overflow-y-auto whitespace-pre-line rounded-xl border border-ink/10 bg-white p-4 text-sm leading-relaxed text-ink-soft focus:outline-none focus:ring-2 focus:ring-primary"
      >
        {agreement.body.trim()}
      </div>

      {isOwner ? (
        <div className="mt-4 space-y-3">
          <label className="flex items-start gap-2.5 text-sm text-ink">
            <input type="checkbox" className="mt-0.5" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            <span>
              I have read and agree to the {agreement.title} on behalf of <strong>{orgName}</strong>, including the {commissionPct}% platform fee,
              and I&apos;m authorized to do so.
            </span>
          </label>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button
            type="button"
            disabled={!checked || pending}
            onClick={accept}
            className="rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary/90 disabled:opacity-50"
          >
            {pending ? "Saving…" : "I agree"}
          </button>
          <p className="text-xs text-ink-soft">We record your name, the time, this version, the fee shown and your IP address as your acceptance.</p>
        </div>
      ) : (
        <p className="mt-4 rounded-xl bg-yellow/50 p-3 text-sm text-ink">
          Only your organization&apos;s owner can accept this agreement. Ask them to sign in and open Create Courses.
        </p>
      )}
    </section>
  );
}
