"use client";

import { type ReactNode } from "react";
import Link from "next/link";
import { Logo } from "@/components/logo";
import { NotificationBell } from "@/components/notifications/notification-bell";

export type Role = "parent" | "caregiver" | "organization";

/**
 * Dashboard top bar + content. Navigation lives in the global AppSidebar, so
 * the bar is just the logo, notifications and the account avatar (the old
 * top-nav duplicated the sidebar, showed "Find jobs" to every role and had a
 * search button with no action).
 */
export function DashboardShell({
  email, initials, unreadCount = 0, children,
}: {
  role: Role;
  name: string;
  email: string | null;
  initials: string;
  unreadCount?: number;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-[#faf5ee]">
      <header className="sticky top-0 z-30 flex h-16 items-center justify-between bg-[#faf5ee] px-4 sm:px-6">
        <Link href="/dashboard" aria-label="The Raising Club — dashboard home"><Logo /></Link>
        <div className="flex items-center gap-2">
          <NotificationBell initialUnread={unreadCount} variant="header" />
          <span title={email ?? ""} className="grid h-9 w-9 place-items-center rounded-full bg-primary/15 text-xs font-bold text-primary">{initials}</span>
        </div>
      </header>

      <main className="min-w-0 px-4 pb-14 pt-2 sm:px-8">{children}</main>
    </div>
  );
}
