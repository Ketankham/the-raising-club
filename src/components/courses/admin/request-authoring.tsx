"use client";

import { useState, useTransition } from "react";
import { requestCourseAuthoring } from "@/lib/courses/author-request-actions";

/** Shown on Courses when the org isn't enabled for course creation yet. */
export function RequestAuthoring({ orgId, orgName, requested }: { orgId: string; orgName: string; requested: boolean }) {
  const [sent, setSent] = useState(requested);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const request = () =>
    start(async () => {
      setError(null);
      const res = await requestCourseAuthoring(orgId);
      if (res.ok) setSent(true);
      else setError(res.error);
    });

  return (
    <section className="rounded-2xl border border-black/5 bg-white p-6 shadow-sm">
      <h2 className="font-display text-xl font-bold text-ink">Create courses on The Raising Club</h2>
      <p className="mt-2 max-w-2xl text-sm text-ink-soft">
        Partner organizations can publish their own courses — free or paid, for everyone or just their members — with their logo on
        every course. Course creation is switched on by our team for each organization.
      </p>
      <ol className="mt-4 space-y-1.5 text-sm text-ink">
        <li>1. Request access for {orgName}.</li>
        <li>2. Our team turns on course creation and you get a notification.</li>
        <li>3. Your organization&apos;s owner accepts the Course Partner Agreement, then you can start creating.</li>
      </ol>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        {sent ? (
          <p role="status" className="rounded-full bg-sage px-4 py-2 text-sm font-semibold text-ink">
            Request sent — we&apos;ll notify you when it&apos;s on.
          </p>
        ) : (
          <button
            type="button"
            onClick={request}
            disabled={pending}
            className="rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary/90 disabled:opacity-60"
          >
            {pending ? "Sending…" : "Request access"}
          </button>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}
      </div>
    </section>
  );
}
