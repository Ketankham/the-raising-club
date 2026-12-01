"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import type { JobFormInput } from "./types";

export type JobSaveResult =
  | { ok: true; id: string }
  | { ok: false; reason: "unauthenticated" | "validation" | "error"; message?: string };

function toRow(input: JobFormInput, ownerId: string) {
  return {
    owner_user_id: ownerId,
    org_id: input.orgId ?? null,
    title: input.title.trim(),
    description: input.description?.trim() || null,
    care_type: input.careType ?? null,
    ages: input.ages,
    schedule: input.schedule,
    schedule_label: input.scheduleLabel?.trim() || null,
    pay_min: input.payMin ?? null,
    pay_max: input.payMax ?? null,
    pay_unit: input.payUnit || "hour",
    hours_per_week: input.hoursPerWeek ?? null,
    location_label: input.locationLabel?.trim() || null,
    zip_code: input.zipCode?.trim() || null,
    start_date: input.startDate || null,
    is_co_hire: input.isCoHire,
    openings: input.openings || 1,
    status: input.status,
  };
}

type Supa = Awaited<ReturnType<typeof createClient>>;

/**
 * Who may post jobs: an onboarded parent or organization account (or a
 * platform admin). Posting on behalf of an org requires being an active
 * owner/admin of THAT org — the job is shown as hosted by it.
 */
async function checkJobPoster(
  supabase: Supa,
  userId: string,
  orgId: string | null | undefined,
): Promise<string | null> {
  const { data: profile } = await supabase
    .from("profiles")
    .select("role, onboarding_completed_at, deactivated_at")
    .eq("id", userId)
    .maybeSingle();
  if (!profile || profile.deactivated_at) return "Your account can’t post jobs.";
  const isAdmin = profile.role === "admin";
  if (!isAdmin) {
    if (profile.role !== "parent" && profile.role !== "organization") {
      return "Only family and organization accounts can post jobs.";
    }
    if (!profile.onboarding_completed_at) return "Finish setting up your account before posting a job.";
  }
  if (orgId && !isAdmin) {
    const { data: membership } = await supabase
      .from("organization_members")
      .select("member_role")
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .eq("status", "active")
      .in("member_role", ["owner", "admin"])
      .maybeSingle();
    if (!membership) return "You can only post jobs for an organization you manage.";
  }
  return null;
}

async function writeSkills(jobId: string, skills: string[]) {
  const supabase = await createClient();
  const { error: delErr } = await supabase.from("job_skills").delete().eq("job_post_id", jobId);
  if (delErr) throw new Error(delErr.message);
  if (skills.length) {
    const { error } = await supabase
      .from("job_skills")
      .insert(skills.map((skill_id) => ({ job_post_id: jobId, skill_id })));
    if (error) throw new Error(error.message);
  }
}

/** Create a job (My Care Posts → Post a job). RLS jobs_manage lets the owner
 *  insert with owner_user_id = self (and the read policy is owner-aware, so the
 *  INSERT … RETURNING via .select() succeeds — see 0022 guardrail). */
export async function createJob(input: JobFormInput): Promise<JobSaveResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };
  if (!input.title.trim()) return { ok: false, reason: "validation", message: "Title is required." };
  if (!input.locationLabel?.trim()) return { ok: false, reason: "validation", message: "Location is required." };
  if (!input.careType) return { ok: false, reason: "validation", message: "Care type is required." };
  const denied = await checkJobPoster(supabase, user.id, input.orgId);
  if (denied) return { ok: false, reason: "validation", message: denied };

  const { data, error } = await supabase
    .from("job_posts")
    .insert(toRow(input, user.id))
    .select("id")
    .single();
  if (error || !data) return { ok: false, reason: "error", message: error?.message };

  try {
    await writeSkills(data.id, input.skills);
  } catch (e) {
    return { ok: false, reason: "error", message: e instanceof Error ? e.message : "Could not save skills." };
  }
  revalidatePath("/dashboard/posts");
  revalidatePath("/jobs");
  return { ok: true, id: data.id };
}

/** Update a job the current user manages. */
export async function updateJob(id: string, input: JobFormInput): Promise<JobSaveResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };
  if (!input.title.trim()) return { ok: false, reason: "validation", message: "Title is required." };
  if (!input.locationLabel?.trim()) return { ok: false, reason: "validation", message: "Location is required." };
  if (!input.careType) return { ok: false, reason: "validation", message: "Care type is required." };

  const denied = await checkJobPoster(supabase, user.id, input.orgId);
  if (denied) return { ok: false, reason: "validation", message: denied };

  const row = toRow(input, user.id);
  // don't reassign ownership on edit
  delete (row as { owner_user_id?: string }).owner_user_id;

  const { data: updated, error } = await supabase.from("job_posts").update(row).eq("id", id).select("id");
  if (error) return { ok: false, reason: "error", message: error.message };
  if (!updated?.length) return { ok: false, reason: "error", message: "Job not found." };

  try {
    await writeSkills(id, input.skills);
  } catch (e) {
    return { ok: false, reason: "error", message: e instanceof Error ? e.message : "Could not save skills." };
  }
  revalidatePath("/dashboard/posts");
  revalidatePath(`/dashboard/posts/${id}/edit`);
  revalidatePath("/jobs");
  return { ok: true, id };
}

export type JobMutResult = { ok: true } | { ok: false; reason: "error"; message?: string };

/** Flip a job's status (e.g. publish a draft → 'open', pause, close, fill). */
export async function setJobStatus(
  id: string,
  status: "draft" | "open" | "closed" | "filled",
): Promise<JobMutResult> {
  if (!["draft", "open", "closed", "filled"].includes(status)) {
    return { ok: false, reason: "error", message: "Invalid status." };
  }
  const supabase = await createClient();
  const { data: updated, error } = await supabase.from("job_posts").update({ status }).eq("id", id).select("id");
  if (error) return { ok: false, reason: "error", message: error.message };
  if (!updated?.length) return { ok: false, reason: "error", message: "Job not found." };
  revalidatePath("/dashboard/posts");
  revalidatePath("/jobs");
  return { ok: true };
}

export async function deleteJob(id: string): Promise<JobMutResult> {
  const supabase = await createClient();
  const { data: deleted, error } = await supabase.from("job_posts").delete().eq("id", id).select("id");
  if (error) return { ok: false, reason: "error", message: error.message };
  if (!deleted?.length) return { ok: false, reason: "error", message: "Job not found." };
  revalidatePath("/dashboard/posts");
  return { ok: true };
}
