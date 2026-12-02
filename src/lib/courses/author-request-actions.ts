"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { emitNotification } from "@/lib/notifications/emit";

type Result = { ok: true } | { ok: false; error: string };

/** An org owner/admin asks TRC to enable course creation. Admins are notified
 *  (at most once a day per org) with a link to the owner's admin page. */
export async function requestCourseAuthoring(orgId: string): Promise<Result> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || user.is_anonymous) return { ok: false, error: "Please sign in." };

  const { data: membership } = await supabase
    .from("organization_members")
    .select("member_role")
    .eq("org_id", orgId)
    .eq("user_id", user.id)
    .eq("status", "active")
    .maybeSingle();
  if (membership?.member_role !== "owner" && membership?.member_role !== "admin") {
    return { ok: false, error: "Only your organization's owner or admins can request this." };
  }

  const admin = createAdminClient();
  if (!admin) return { ok: false, error: "Not available right now. Please try again later." };

  const { data: org, error } = await admin
    .from("organizations")
    .select("name, owner_user_id, can_author_courses, course_author_requested_at")
    .eq("id", orgId)
    .maybeSingle();
  if (error || !org) return { ok: false, error: "Not available right now. Please try again later." };
  if (org.can_author_courses) return { ok: true };

  const last = org.course_author_requested_at ? +new Date(org.course_author_requested_at) : 0;
  if (Date.now() - last < 24 * 3600 * 1000) return { ok: true }; // already asked today

  const { error: upErr } = await admin
    .from("organizations")
    .update({ course_author_requested_at: new Date().toISOString() })
    .eq("id", orgId);
  if (upErr) return { ok: false, error: "Could not send your request. Please try again." };

  const { data: admins } = await admin.from("profiles").select("id").eq("role", "admin").is("deactivated_at", null);
  await Promise.all(
    (admins ?? []).map((a: { id: string }) =>
      emitNotification({
        typeKey: "course.author_requested",
        userId: a.id,
        vars: { org_name: org.name },
        link: `/admin/users/${org.owner_user_id}`,
      }),
    ),
  );
  revalidatePath("/manage/courses");
  return { ok: true };
}
