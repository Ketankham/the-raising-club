import { redirect, requireUserProfile } from "@/lib/guards";

/**
 * "My courses" (dashboard top nav, caregiver profile). There was never a page
 * here, so these links 404'd. Send people where their courses actually live:
 *   - owners/admins of an org enabled for course authoring → the courses they
 *     manage (/manage/courses)
 *   - everyone else → the courses they're taking (/courses/my)
 * Locale is preserved by the guards' redirect.
 */
export default async function MyCoursesRedirect() {
  const { supabase, user, profile } = await requireUserProfile();

  if (profile.role === "admin") return redirect("/admin/courses");

  const { count } = await supabase
    .from("organization_members")
    .select("org_id, organizations!inner ( can_author_courses )", { count: "exact", head: true })
    .eq("user_id", user.id)
    .eq("status", "active")
    .in("member_role", ["owner", "admin"])
    .eq("organizations.can_author_courses", true);

  return redirect((count ?? 0) > 0 ? "/manage/courses" : "/courses/my");
}
