"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { approveCourse, requestCourseChanges } from "@/lib/courses/admin-actions";

/** Approve / request changes for one submitted org course. */
export function ReviewActions({ courseId }: { courseId: string }) {
  const router = useRouter();
  const [mode, setMode] = useState<"idle" | "changes">("idle");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok: true } | { ok: false; message: string }>) =>
    start(async () => {
      setError(null);
      const res = await fn();
      if (!res.ok) setError(res.message);
      else router.refresh();
    });

  if (mode === "changes") {
    return (
      <div className="w-full space-y-2">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-ink">What should they change?</span>
          <textarea
            autoFocus
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-xl border border-ink/15 bg-white px-3 py-2 text-sm text-ink focus:border-primary focus:outline-none"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={pending || !note.trim()}
            onClick={() => run(() => requestCourseChanges(courseId, note))}
            className="rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary/90 disabled:opacity-60"
          >
            Send to organization
          </button>
          <button type="button" onClick={() => setMode("idle")} className="rounded-full px-4 py-2 text-sm font-semibold text-ink-soft hover:text-ink">
            Cancel
          </button>
        </div>
        {error && <p className="text-xs text-red-600">{error}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => run(() => approveCourse(courseId))}
        className="rounded-full bg-[#7ba84f] px-4 py-2 text-sm font-semibold text-white hover:brightness-95 disabled:opacity-60"
      >
        {pending ? "Saving…" : "Approve & publish"}
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() => setMode("changes")}
        className="rounded-full border border-ink/15 px-4 py-2 text-sm font-semibold text-ink hover:bg-cream disabled:opacity-60"
      >
        Request changes
      </button>
      {error && <p className="w-full text-xs text-red-600">{error}</p>}
    </div>
  );
}
