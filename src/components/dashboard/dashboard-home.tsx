import Link from "next/link";
import { ArrowRight, Check, BookOpen, MapPin, UserRound, type LucideIcon } from "lucide-react";
import type { Role } from "./dashboard-shell";
import { DashboardTour } from "./dashboard-tour";
import type { MyCourseRow } from "@/lib/courses/learner-queries";
import type { EventListItem } from "@/lib/events/types";
import { locationLabel, shortDateLabel } from "@/lib/events/format";

/*
 * Dashboard home — "cleaner, same style" layout (see the Dashboard Cleanup
 * design canvas). One primary action in the hero, one link per card, a slim
 * journey line, no decorative squiggles. Same palette, fonts and radii.
 */

const TONE = { peach: "bg-[#fbeadd]", sage: "bg-[#e6ecd6]", lavender: "bg-[#ece9f5]" } as const;

/** A themed card: title + subtitle, then one white panel with a status row and
 *  a single link. `tourId` is the anchor the first-visit tour points at. */
function ThemeCard({
  tone,
  title,
  subtitle,
  icon: Icon,
  iconCls,
  status,
  detail,
  extra,
  linkLabel,
  href,
  tourId,
}: {
  tone: keyof typeof TONE;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  iconCls: string;
  status: string;
  detail: string;
  extra?: React.ReactNode;
  linkLabel: string;
  href: string;
  tourId: string;
}) {
  return (
    <section data-tour={tourId} aria-labelledby={`card-${tourId}`} className={`flex min-w-0 flex-col gap-4 rounded-2xl p-6 ${TONE[tone]}`}>
      <div>
        <h2 id={`card-${tourId}`} className="font-display text-lg font-semibold text-ink">{title}</h2>
        <p className="mt-1 text-sm leading-snug text-ink-soft">{subtitle}</p>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3 rounded-xl bg-white/80 p-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${iconCls}`} aria-hidden>
            <Icon className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 break-words text-sm font-semibold text-ink">{status}</p>
            <p className="mt-0.5 line-clamp-2 break-words text-[0.8rem] text-ink-soft">{detail}</p>
          </div>
        </div>
        {extra}
        <Link
          href={href}
          className="mt-auto inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-semibold text-ink hover:underline"
        >
          {linkLabel} <ArrowRight className="h-4 w-4" aria-hidden />
        </Link>
      </div>
    </section>
  );
}

function ProgressBar({ pct, className = "" }: { pct: number; className?: string }) {
  return (
    <div
      role="progressbar"
      aria-label="Course progress"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      className={`h-2 overflow-hidden rounded-full bg-ink/10 ${className}`}
    >
      <div className="h-full rounded-full bg-olive transition-all" style={{ width: `${pct}%` }} />
    </div>
  );
}

export function DashboardHome({
  name,
  showTour,
  inProgressCourse,
  nextEvent,
  courseCount,
}: {
  role: Role;
  userId: string;
  name: string;
  showTour?: boolean;
  inProgressCourse?: MyCourseRow | null;
  nextEvent?: EventListItem | null;
  courseCount?: number;
}) {
  const course = inProgressCourse ?? null;
  const courseHref = course ? `/courses/${course.slug}` : "/courses";
  const pct = course && course.totalModules > 0 ? Math.round((course.completedModules / course.totalModules) * 100) : 0;

  const steps = [
    { label: "Set your preferences", done: true },
    { label: "Take one foundation lesson", done: !!course?.completedModules },
    { label: "Attend your first gathering", done: false },
  ];
  const doneCount = steps.filter((s) => s.done).length;

  return (
    <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-8">
      <h1 className="font-display text-[1.75rem] font-bold leading-tight text-ink">Welcome back, {name}</h1>

      {/* NEXT BEST STEP — one primary action */}
      <section
        aria-labelledby="next-step"
        className="flex flex-wrap items-end justify-between gap-6 rounded-2xl bg-[#f3ead6] p-6 sm:p-8"
      >
        <div className="min-w-0 flex-[1_1_420px]">
          <p className="text-[0.7rem] font-semibold uppercase tracking-wider text-ink-soft">Your next best step</p>
          {course ? (
            <>
              <h2 id="next-step" className="mt-2 font-serif text-2xl font-semibold leading-tight text-ink sm:text-[2rem]">
                Continue: {course.title}
              </h2>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <ProgressBar pct={pct} className="w-48" />
                <span className="text-sm text-ink-soft">
                  {pct}% · {course.completedModules} of {course.totalModules} modules
                </span>
              </div>
            </>
          ) : (
            <>
              <h2 id="next-step" className="mt-2 font-serif text-2xl font-semibold leading-tight text-ink sm:text-[2rem]">
                Start your first course
              </h2>
              <p className="mt-3 max-w-xl text-[0.95rem] leading-relaxed text-ink-soft">
                Short, practical lessons you can apply today.
              </p>
            </>
          )}
        </div>
        <Link
          href={courseHref}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-yellow px-6 text-sm font-semibold text-ink transition hover:brightness-95"
        >
          {course ? "Continue lesson" : "Browse courses"} <ArrowRight className="h-4 w-4" aria-hidden />
        </Link>
      </section>

      {/* THREE CARDS — one link each */}
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        <ThemeCard
          tourId="connect"
          tone="peach"
          title="Connect"
          subtitle="Build your club with other parents, caregivers or educators."
          icon={UserRound}
          iconCls="bg-pink text-primary"
          status="Your Raising Club"
          detail="Trusted caregivers and nearby families"
          linkLabel="Find caregivers"
          href="/connect"
        />

        <ThemeCard
          tourId="learn"
          tone="sage"
          title="Learn"
          subtitle="Short lessons you can use today."
          icon={BookOpen}
          iconCls="bg-sage text-ink"
          status={
            course
              ? course.title
              : courseCount
                ? `${courseCount} course${courseCount > 1 ? "s" : ""} enrolled`
                : "No courses yet"
          }
          detail={course ? `${course.completedModules} of ${course.totalModules} modules done` : "Pick one to get started"}
          extra={course ? <ProgressBar pct={pct} /> : undefined}
          linkLabel="Browse courses"
          href="/courses"
        />

        <ThemeCard
          tourId="events"
          tone="lavender"
          title="Events"
          subtitle="Meet people who care like you."
          icon={MapPin}
          iconCls="bg-lavender text-[#7f6bb8]"
          status={nextEvent ? nextEvent.title : "No upcoming events"}
          detail={
            nextEvent
              ? [
                  nextEvent.nextSession ? shortDateLabel(nextEvent.nextSession.startsAt, nextEvent.timezone ?? undefined) : "Upcoming",
                  nextEvent.location ? locationLabel(nextEvent.location) : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "Find gatherings near you"
          }
          linkLabel={nextEvent ? "View event" : "Browse events"}
          href={nextEvent ? `/events/${nextEvent.slug}` : "/events"}
        />
      </div>

      {/* YOUR JOURNEY — slim progress line */}
      <section
        aria-labelledby="journey"
        className="flex flex-wrap items-center gap-x-10 gap-y-4 border-t border-ink/10 pt-6"
      >
        <div>
          <h2 id="journey" className="font-display text-base font-semibold text-ink">Your journey</h2>
          <p className="mt-0.5 text-[0.8rem] text-ink-soft">{doneCount} of {steps.length} done</p>
        </div>
        <ol className="flex flex-[1_1_480px] flex-wrap gap-x-8 gap-y-3">
          {steps.map((s) => (
            <li key={s.label} className="flex items-center gap-2.5 text-sm text-ink">
              {s.done ? (
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-olive text-white">
                  <Check className="h-3.5 w-3.5" strokeWidth={3} aria-hidden />
                  <span className="sr-only">Done:</span>
                </span>
              ) : (
                <span className="h-6 w-6 shrink-0 rounded-full border-2 border-ink/25">
                  <span className="sr-only">To do:</span>
                </span>
              )}
              <span className={s.done ? "text-ink" : "text-ink-soft"}>{s.label}</span>
            </li>
          ))}
        </ol>
      </section>

      {showTour && <DashboardTour />}
    </div>
  );
}
