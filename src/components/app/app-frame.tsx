"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { stripLocale } from "@/lib/locale-path";
import { AppSidebar, type SidebarRole } from "./app-sidebar";

// Routes that manage their own chrome (no global sidebar). /admin renders its
// own AdminShell. /manage is intentionally absent: org event-managers keep the
// normal app sidebar there (admins, not a SIDEBAR_ROLE, get AdminShell instead).
const NO_SIDEBAR = ["/onboarding", "/sign-in", "/review", "/deactivated", "/admin", "/auth", "/terms", "/privacy"];

const SIDEBAR_ROLES: SidebarRole[] = ["parent", "caregiver", "organization"];

/**
 * Global app frame. For logged-in parent/caregiver/organization users it pins
 * the collapsible sidebar to the left on every page (public + in-app); guests,
 * admins, and auth/onboarding flows render without it.
 */
export function AppFrame({
  role, expanded, unreadCount, canAuthorCourses = false, children,
}: {
  role: string | null;
  expanded: boolean;
  unreadCount: number;
  canAuthorCourses?: boolean;
  children: ReactNode;
}) {
  // Locale-free path so route checks work on /es/... too.
  const pathname = stripLocale(usePathname());
  const show =
    !!role &&
    (SIDEBAR_ROLES as string[]).includes(role) &&
    !NO_SIDEBAR.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  if (!show) return <>{children}</>;

  return (
    <div className="flex min-h-screen w-full">
      <AppSidebar role={role as SidebarRole} defaultExpanded={expanded} unreadCount={unreadCount} canAuthorCourses={canAuthorCourses} />
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
