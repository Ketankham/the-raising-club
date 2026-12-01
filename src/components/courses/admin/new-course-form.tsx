"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { createCourse } from "@/lib/courses/admin-actions";

export function NewCourseForm({
  basePath = "/admin/courses",
  orgs = [],
}: {
  /** Where the editor lives: /admin/courses (TRC) or /manage/courses (org authors). */
  basePath?: string;
  /** Org authors: the organizations they may create courses for. */
  orgs?: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [orgId, setOrgId] = useState<string | null>(orgs[0]?.id ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    start(async () => {
      setErr(null);
      const res = await createCourse(title.trim(), orgId);
      if (res.ok) router.push(`${basePath}/${res.id}/edit`);
      else setErr(res.message ?? `Could not create (${res.reason}).`);
    });
  };

  return (
    <form onSubmit={submit} className="rounded-2xl border border-black/5 bg-white p-5 shadow-sm">
      <label className="block">
        <span className="mb-1 block text-sm font-semibold text-ink">Course title</span>
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Foundations of Infant & Toddler Caregiving"
          className="w-full rounded-xl border border-ink/15 bg-white px-3 py-2.5 text-sm text-ink placeholder:text-ink-soft/60 focus:border-primary focus:outline-none"
        />
      </label>
      {orgs.length > 1 && (
        <label className="mt-4 block">
          <span className="mb-1 block text-sm font-semibold text-ink">Organization</span>
          <select
            value={orgId ?? ""}
            onChange={(e) => setOrgId(e.target.value)}
            className="w-full rounded-xl border border-ink/15 bg-white px-3 py-2.5 text-sm text-ink focus:border-primary focus:outline-none"
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>
        </label>
      )}
      {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
      <button
        type="submit"
        disabled={pending || !title.trim()}
        className="mt-4 inline-flex items-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-semibold text-white hover:bg-primary/90 disabled:opacity-60"
      >
        {pending ? "Creating…" : "Create & continue"} <ArrowRight size={16} />
      </button>
      <p className="mt-3 text-xs text-ink-soft">
        We&apos;ll create a draft and take you to the editor to build chapters, modules, the quiz, and the certificate.
        {orgs.length > 0 && " Our team reviews every course before it goes live."}
      </p>
    </form>
  );
}
