"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe/server";
import { refundEventRegistration } from "./refund";
import { emitRegistrationCancelled } from "./notify";
import type { EventFormInput } from "./types";

export type SaveEventResult =
  | { ok: true; id: string; slug: string }
  | { ok: false; reason: "unauthenticated" | "forbidden" | "error"; message?: string };

type Supa = Awaited<ReturnType<typeof createClient>>;

/** Who is calling, and which orgs can they manage events for? null = not allowed. */
async function managerContext(
  supabase: Supa,
  userId: string,
): Promise<{ isAdmin: boolean; orgIds: string[] } | null> {
  const { data: me } = await supabase
    .from("profiles")
    .select("role, deactivated_at")
    .eq("id", userId)
    .maybeSingle();
  if (!me || me.deactivated_at) return null;
  if (me.role === "admin") return { isAdmin: true, orgIds: [] };
  const { data } = await supabase
    .from("organization_members")
    .select("org_id")
    .eq("user_id", userId)
    .in("member_role", ["owner", "admin"])
    .eq("status", "active");
  const orgIds = (data ?? []).map((r: { org_id: string }) => r.org_id);
  return orgIds.length ? { isAdmin: false, orgIds } : null;
}

/** Can this user manage the given event? (admin, creator, or admin of its org) */
async function canManageEvent(supabase: Supa, userId: string, eventId: string): Promise<boolean> {
  const ctx = await managerContext(supabase, userId);
  if (!ctx) return false;
  if (ctx.isAdmin) return true;
  const admin = createAdminClient();
  if (!admin) return false;
  const { data: ev } = await admin
    .from("events")
    .select("created_by, org_id")
    .eq("id", eventId)
    .maybeSingle();
  if (!ev) return false;
  return ev.created_by === userId || (!!ev.org_id && ctx.orgIds.includes(ev.org_id as string));
}

/** Registration + its event, read with the service role (callers authorize). */
async function loadRegistration(registrationId: string) {
  const admin = createAdminClient();
  if (!admin) return { admin: null, reg: null };
  const { data: reg } = await admin
    .from("event_registrations")
    .select("id, status, event_id, registrant_user_id")
    .eq("id", registrationId)
    .maybeSingle();
  return { admin, reg: reg as { id: string; status: string; event_id: string; registrant_user_id: string } | null };
}

function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${base || "event"}-${suffix}`;
}

function eventColumns(form: EventFormInput) {
  return {
    title: form.title,
    summary: form.summary ?? null,
    what_to_expect: form.whatToExpect ?? null,
    hero_image_url: form.heroImageUrl ?? null,
    join_mode: form.joinMode,
    style: form.style ?? null,
    participation_type: form.participationType,
    age_min_months: form.ageMinMonths ?? null,
    age_max_months: form.ageMaxMonths ?? null,
    price_model: form.priceModel,
    price_cents: form.priceModel === "paid" ? form.priceCents : 0,
    child_capacity: form.childCapacity ?? null,
    adult_capacity: form.adultCapacity ?? null,
    visibility: form.visibility,
    status: form.status,
    requires_approval: form.requiresApproval,
    waitlist_enabled: form.waitlistEnabled,
    is_featured: form.isFeatured,
    timezone: form.timezone,
    published_at: form.status === "published" ? new Date().toISOString() : null,
  };
}

async function writeSessionAndLocation(
  supabase: Awaited<ReturnType<typeof createClient>>,
  eventId: string,
  form: EventFormInput,
) {
  // Replace the single session + location (this admin form models one of each).
  await supabase.from("event_sessions").delete().eq("event_id", eventId);
  if (form.startsAt && form.endsAt) {
    await supabase
      .from("event_sessions")
      .insert({ event_id: eventId, starts_at: form.startsAt, ends_at: form.endsAt });
  }

  await supabase.from("event_locations").delete().eq("event_id", eventId);
  const loc = form.location;
  if (loc.kind === "digital") {
    await supabase.from("event_locations").insert({
      event_id: eventId,
      kind: "digital",
      platform: loc.platform || null,
      join_url: loc.joinUrl || null,
    });
  } else if (loc.neighborhood || loc.address) {
    await supabase.from("event_locations").insert({
      event_id: eventId,
      kind: "physical",
      neighborhood: loc.neighborhood || null,
      address: loc.address || null,
      arrival_notes: loc.arrivalNotes || null,
      lat: loc.lat ?? null,
      lng: loc.lng ?? null,
    });
  }

  // Resources (external links, max 5) — replace the set.
  await supabase.from("event_resources").delete().eq("event_id", eventId);
  const resources = (form.resources ?? [])
    .filter((r) => r.label.trim() && r.url.trim())
    .slice(0, 5)
    .map((r, i) => ({
      event_id: eventId,
      label: r.label.trim(),
      url: r.url.trim(),
      kind: r.kind || "link",
      position: i,
      registrants_only: true,
    }));
  if (resources.length) await supabase.from("event_resources").insert(resources);

  // Instructors — replace the set.
  await supabase.from("event_instructors").delete().eq("event_id", eventId);
  const instructors = (form.instructors ?? [])
    .filter((i) => i.name.trim())
    .map((i, idx) => ({
      event_id: eventId,
      name: i.name.trim(),
      role_label: i.roleLabel?.trim() || null,
      bio: i.bio?.trim() || null,
      avatar_url: i.avatarUrl?.trim() || null,
      position: idx,
    }));
  if (instructors.length) await supabase.from("event_instructors").insert(instructors);
}

/**
 * Organizer display name shown on the list + detail screens: the organization's
 * name when the host belongs to a company, otherwise the creator's own name
 * (falling back to "The Raising Club" for platform events).
 */
async function resolveHostName(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string | null,
  creatorUserId: string,
): Promise<string> {
  if (orgId) {
    const { data } = await supabase.from("organizations").select("name").eq("id", orgId).maybeSingle();
    if (data?.name) return data.name;
  }
  const { data: p } = await supabase
    .from("profiles")
    .select("preferred_name, first_name, last_name, role")
    .eq("id", creatorUserId)
    .maybeSingle();
  const name =
    p?.preferred_name || [p?.first_name, p?.last_name].filter(Boolean).join(" ").trim();
  if (name) return name;
  return "The Raising Club";
}

export async function createEvent(form: EventFormInput): Promise<SaveEventResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  // Server actions are public endpoints: only platform admins and org
  // owners/admins may create events, and an org manager may only create events
  // for an org they manage (no hosting under another org's name).
  const ctx = await managerContext(supabase, user.id);
  if (!ctx) return { ok: false, reason: "forbidden" };
  const orgId = form.orgId ?? null;
  if (!ctx.isAdmin && (!orgId || !ctx.orgIds.includes(orgId))) {
    return { ok: false, reason: "forbidden" };
  }

  const slug = slugify(form.title);
  const hostName = await resolveHostName(supabase, orgId, user.id);
  const { data, error } = await supabase
    .from("events")
    .insert({
      ...eventColumns(form),
      // "Featured" placement is a platform (admin) decision.
      is_featured: ctx.isAdmin ? form.isFeatured : false,
      slug,
      created_by: user.id,
      org_id: orgId,
      host_type: orgId ? "organization" : "trc",
      host_name: hostName,
    })
    .select("id, slug")
    .single();

  // RLS rejects an insert the user isn't allowed to make.
  if (error) {
    const forbidden = /row-level security|policy/i.test(error.message);
    return { ok: false, reason: forbidden ? "forbidden" : "error", message: error.message };
  }

  await writeSessionAndLocation(supabase, data.id, form);
  revalidatePath("/manage/events");
  revalidatePath("/events");
  return { ok: true, id: data.id, slug: data.slug };
}

export async function updateEvent(form: EventFormInput): Promise<SaveEventResult> {
  if (!form.id) return { ok: false, reason: "error", message: "Missing id" };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: "unauthenticated" };

  const ctx = await managerContext(supabase, user.id);
  if (!ctx) return { ok: false, reason: "forbidden" };

  // Recompute the host name from the event's own org/creator (not the editor).
  const { data: existing } = await supabase
    .from("events")
    .select("org_id, created_by, is_featured")
    .eq("id", form.id)
    .maybeSingle();
  if (!existing) return { ok: false, reason: "forbidden" };
  const hostName = await resolveHostName(
    supabase,
    existing?.org_id ?? null,
    existing?.created_by ?? user.id,
  );

  const { data, error } = await supabase
    .from("events")
    .update({
      ...eventColumns(form),
      host_name: hostName,
      // Non-admins can't change "Featured" placement.
      is_featured: ctx.isAdmin ? form.isFeatured : existing.is_featured,
    })
    .eq("id", form.id)
    .select("id, slug")
    .maybeSingle();

  if (error) return { ok: false, reason: "error", message: error.message };
  if (!data) return { ok: false, reason: "forbidden" }; // RLS filtered the row out

  await writeSessionAndLocation(supabase, form.id, form);
  revalidatePath("/manage/events");
  revalidatePath(`/events/${data.slug}`);
  return { ok: true, id: data.id, slug: data.slug };
}

export type AttendanceResult = { ok: boolean; message?: string };

export async function setAttendanceStatus(
  regChildId: string,
  status: "registered" | "attended" | "no_show" | "cancelled",
): Promise<AttendanceResult> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("event_registration_children")
    .update({ attendance_status: status })
    .eq("id", regChildId)
    .select("id");
  if (error) return { ok: false, message: "Could not update attendance." };
  // RLS filters rows the caller can't manage — 0 rows means not allowed/not found.
  if (!data?.length) return { ok: false, message: "Not allowed or not found." };
  return { ok: true };
}

/**
 * Approve or deny a registration on an approval-gated event ("Requires approval").
 * New registrations come in as `pending`; the host confirms or denies them here.
 * Only a manager of the registration's event may do this (checked here and by
 * RLS). Denying a PAID registration refunds it first; if the refund can't be
 * issued the registration is left unchanged and the error is returned.
 * `denied` frees the child capacity (excluded from counts). The event id is
 * derived from the registration row, never trusted from the client.
 */
export async function setRegistrationStatus(
  registrationId: string,
  status: "confirmed" | "denied",
  _eventId?: string,
): Promise<AttendanceResult> {
  void _eventId;
  if (status !== "confirmed" && status !== "denied") return { ok: false, message: "Invalid status." };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Not signed in" };

  const { admin, reg } = await loadRegistration(registrationId);
  if (!admin) return { ok: false, message: "Not configured." };
  if (!reg || !(await canManageEvent(supabase, user.id, reg.event_id))) {
    return { ok: false, message: "Not allowed or not found." };
  }
  if (reg.status === "cancelled") return { ok: false, message: "This registration was cancelled." };

  if (status === "denied") {
    const resolved = await getStripe();
    const refund = await refundEventRegistration(admin, resolved?.stripe ?? null, registrationId);
    if (!refund.ok) return { ok: false, message: refund.message };
  }

  const { data, error } = await supabase
    .from("event_registrations")
    .update({
      status,
      ...(status === "confirmed" ? { approved_at: new Date().toISOString() } : {}),
    })
    .eq("id", registrationId)
    .select("id");
  if (error) return { ok: false, message: "Could not update the registration." };
  if (!data?.length) return { ok: false, message: "Not allowed or not found." };

  revalidatePath(`/manage/events/${reg.event_id}/roster`);
  return { ok: true };
}

export type AdminCancelResult =
  | { ok: true; refunded: boolean; amountCents: number }
  | { ok: false; message?: string };

/**
 * Host/admin cancels a registration + issues a refund. Only a manager of the
 * registration's event may do this (event id derived from the registration row,
 * not the client). The refund runs FIRST: if a refund is owed but can't be
 * issued, the registration is left as-is and the error is returned, so a
 * registrant is never cancelled-but-unrefunded silently. Then the registration
 * is cancelled and the registrant notified (event.cancelled).
 */
export async function adminCancelRegistration(
  registrationId: string,
  _eventId?: string,
): Promise<AdminCancelResult> {
  void _eventId;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Not signed in" };

  const { admin, reg } = await loadRegistration(registrationId);
  if (!admin) return { ok: false, message: "Not configured." };
  if (!reg || !(await canManageEvent(supabase, user.id, reg.event_id))) {
    return { ok: false, message: "Not allowed or not found" };
  }
  if (reg.status === "cancelled") return { ok: false, message: "Already cancelled." };

  const resolved = await getStripe();
  const refund = await refundEventRegistration(admin, resolved?.stripe ?? null, registrationId);
  if (!refund.ok) return { ok: false, message: refund.message };

  const { data: updated, error } = await supabase
    .from("event_registrations")
    .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
    .eq("id", registrationId)
    .select("id")
    .maybeSingle();
  if (error || !updated) {
    if (refund.refunded) {
      console.error("[events] refund issued but cancel failed", registrationId, error?.message);
    }
    return { ok: false, message: "Could not cancel the registration. Please try again." };
  }

  await emitRegistrationCancelled(admin, reg.event_id, reg.registrant_user_id);

  revalidatePath(`/manage/events/${reg.event_id}/roster`);
  return { ok: true, refunded: refund.refunded, amountCents: refund.amountCents };
}
