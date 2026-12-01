"use client";

import { useState, useTransition } from "react";
import { setOrgCourseAuthoring } from "@/lib/courses/admin-actions";

/** Admin switch: may this organization create courses (reviewed before going live)? */
export function OrgCourseAuthoringToggle({ orgId, orgName, initial }: { orgId: string; orgName: string; initial: boolean }) {
  const [enabled, setEnabled] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const toggle = () => {
    const next = !enabled;
    setError(null);
    start(async () => {
      const res = await setOrgCourseAuthoring(orgId, next);
      if (res.ok) setEnabled(next);
      else setError(res.message);
    });
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-semibold text-ink">Can create courses</p>
          <p className="text-xs text-ink-soft">
            {enabled
              ? `${orgName} can draft courses. Each one comes to Courses → Review before it goes live.`
              : `Turn on to let ${orgName}'s owners and admins create courses.`}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Can create courses"
          onClick={toggle}
          disabled={pending}
          className={`relative h-7 w-12 shrink-0 rounded-full transition disabled:opacity-60 ${enabled ? "bg-[#7ba84f]" : "bg-ink/20"}`}
        >
          <span className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition ${enabled ? "left-6" : "left-1"}`} />
        </button>
      </div>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
    </div>
  );
}
