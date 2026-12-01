import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Eye } from "lucide-react";
import { requireOrgCourseAuthor } from "@/lib/guards";
import { getCourseForEdit, getCourseReviewMeta, getCourseTaxonomy } from "@/lib/courses/admin";
import { CourseEditor } from "@/components/courses/admin/course-editor";
import { getAgreementStatus } from "@/lib/courses/agreement";

export default async function EditOrgCoursePage({ params }: { params: Promise<{ id: string }> }) {
  const { orgs } = await requireOrgCourseAuthor();
  const { id } = await params;
  const [initial, review, taxonomy] = await Promise.all([getCourseForEdit(id), getCourseReviewMeta(id), getCourseTaxonomy()]);
  // RLS already limits reads to courses this user manages; also require that it
  // belongs to one of their enabled orgs (not just any published course).
  if (!initial || !review?.orgId || !orgs.some((o) => o.id === review.orgId)) notFound();
  const agreement = await getAgreementStatus(review.orgId);

  return (
    <div className="mx-auto max-w-4xl">
      <div className="mb-4 flex items-center justify-between">
        <Link href="/manage/courses" className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-soft hover:text-ink">
          <ArrowLeft size={16} /> Back to courses
        </Link>
        <Link
          href={`/courses/${review.slug}`}
          className="inline-flex items-center gap-1.5 rounded-full border border-ink/15 px-4 py-2 text-sm font-semibold text-ink-soft hover:text-ink"
        >
          <Eye size={15} /> Preview
        </Link>
      </div>
      <h1 className="mb-6 font-display text-2xl font-bold text-ink">Edit course</h1>
      <CourseEditor initial={initial} taxonomy={taxonomy} mode="org" review={review} agreementAccepted={agreement.accepted} />
    </div>
  );
}
