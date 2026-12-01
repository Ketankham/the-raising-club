import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireOrgCourseAuthor } from "@/lib/guards";
import { NewCourseForm } from "@/components/courses/admin/new-course-form";
import { redirect } from "next/navigation";
import { getAgreementStatus } from "@/lib/courses/agreement";

export default async function NewOrgCoursePage() {
  const { orgs: allOrgs } = await requireOrgCourseAuthor();
  // Only orgs whose owner accepted the current Course Partner Agreement can create.
  const statuses = await Promise.all(allOrgs.map((o) => getAgreementStatus(o.id)));
  const orgs = allOrgs.filter((_, i) => statuses[i].accepted);
  if (orgs.length === 0) redirect("/manage/courses");
  return (
    <div className="mx-auto max-w-2xl">
      <Link href="/manage/courses" className="mb-4 inline-flex items-center gap-1.5 text-sm font-semibold text-ink-soft hover:text-ink">
        <ArrowLeft size={16} /> Back to courses
      </Link>
      <h1 className="mb-6 font-display text-2xl font-bold text-ink">Create course</h1>
      <NewCourseForm basePath="/manage/courses" orgs={orgs} />
    </div>
  );
}
