import { redirect } from "next/navigation";
import { requireUserProfile } from "@/lib/guards";
import { getOrgProfileForUser } from "@/lib/org-profile";
import { OrgProfile } from "@/components/profile/org-profile";
import { listOrgCourses } from "@/lib/courses/queries";

/** The signed-in organization's own profile page (manager-editable). */
export default async function MyOrgProfilePage() {
  const { user, profile } = await requireUserProfile();

  // Any active member (owner, admin, or invited staff of any role) sees the
  // org; only owners/admins can edit (isManager).
  const data = await getOrgProfileForUser(user.id);
  if (!data) redirect(profile.role === "organization" ? "/onboarding/resume" : "/dashboard");

  const courses = await listOrgCourses(data.orgId);
  return <OrgProfile data={data} isOwner={data.isManager} courses={courses} />;
}
