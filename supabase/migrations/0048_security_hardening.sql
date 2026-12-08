-- 0048_security_hardening.sql
-- Security audit fixes. RLS is the real boundary (clients talk to PostgREST
-- directly with the publishable key), so every rule the UI implies must also be
-- enforced here. Idempotent; safe to re-run.
-- Run order: 0047 -> 0048.

-- ===========================================================================
-- Helper: is the caller an end-user JWT (not service role / definer code)?
-- The guard TRIGGERS below are deliberately SECURITY INVOKER: inside them
-- current_user is `authenticated`/`anon` for a direct PostgREST write, the
-- owner (postgres) when the write comes from a trusted SECURITY DEFINER RPC
-- (e.g. submit_course_quiz), and `service_role` for the service key. Lookups
-- that need to see past RLS go through the small SECURITY DEFINER helpers
-- defined next to each trigger.
-- ===========================================================================
create or replace function is_end_user_caller()
returns boolean language sql stable as $$
  select current_user in ('authenticated', 'anon');
$$;

create or replace function org_owner_of(target_org uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select owner_user_id from organizations where id = target_org;
$$;

-- ===========================================================================
-- 1. profiles: users could self-promote to admin (`role = 'admin'`) and edit
--    platform-owned columns (deactivation, risk score, billing snapshot).
--    `profiles_update_own` had no column restrictions and is_admin() reads
--    profiles.role, so `PATCH /profiles {"role":"admin"}` granted full admin.
-- ===========================================================================
create or replace function protect_profile_columns()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;

  -- Never let an end user grant or drop the admin role.
  if new.role is distinct from old.role
     and (new.role = 'admin' or old.role = 'admin') then
    raise exception 'Not allowed to change this role' using errcode = '42501';
  end if;

  -- Platform-owned columns: silently keep the stored value so legitimate
  -- whole-row updates from the app keep working.
  new.deactivated_at         := old.deactivated_at;
  new.risk_score             := old.risk_score;
  new.risk_flagged           := old.risk_flagged;
  new.risk_checked_at        := old.risk_checked_at;
  new.authenticate_user_code := old.authenticate_user_code;
  new.stripe_customer_id     := old.stripe_customer_id;
  new.active_plan_id         := old.active_plan_id;
  new.plan_status            := old.plan_status;
  new.entitlement_until      := old.entitlement_until;
  new.email_confirmed_at     := old.email_confirmed_at;
  new.created_at             := old.created_at;
  return new;
end;
$$;

drop trigger if exists profiles_protect_columns on profiles;
create trigger profiles_protect_columns
  before update on profiles
  for each row execute function protect_profile_columns();

-- An end user must not be able to INSERT a profile row with privileged values
-- either (rows are created by handle_new_auth_user; this is belt-and-braces).
create or replace function protect_profile_insert()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() and new.role = 'admin' then
    raise exception 'Not allowed to set this role' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_protect_insert on profiles;
create trigger profiles_protect_insert
  before insert on profiles
  for each row execute function protect_profile_insert();

-- ===========================================================================
-- 2. organization_members: `orgmembers_self_insert` let ANY user add themselves
--    to ANY org with member_role 'owner' (=> is_org_admin() => manage its
--    events, jobs, staff, roster PII). Self-insert is now only allowed for the
--    org's actual owner (the onboarding path).
-- ===========================================================================
drop policy if exists orgmembers_self_insert on organization_members;
create policy orgmembers_self_insert on organization_members
  for insert with check (
    user_id = auth.uid()
    and org_owner_of(organization_members.org_id) = auth.uid()
  );

-- Org admins may manage members, but must not be able to mint/transfer
-- ownership or demote the owner (only the owner row via onboarding, or a
-- platform admin, may hold 'owner').
create or replace function protect_org_member_roles()
returns trigger language plpgsql set search_path = public as $$
declare
  v_owner uuid;
begin
  if not is_end_user_caller() or is_admin() then
    return coalesce(new, old);
  end if;
  v_owner := org_owner_of(coalesce(new.org_id, old.org_id));

  if tg_op in ('INSERT', 'UPDATE') then
    if new.member_role = 'owner' and new.user_id is distinct from v_owner then
      raise exception 'Only the organization owner can hold the owner role' using errcode = '42501';
    end if;
  end if;
  if tg_op in ('UPDATE', 'DELETE') then
    if old.user_id = v_owner and auth.uid() is distinct from v_owner then
      raise exception 'The organization owner cannot be changed or removed' using errcode = '42501';
    end if;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists org_members_protect_roles on organization_members;
create trigger org_members_protect_roles
  before insert or update or delete on organization_members
  for each row execute function protect_org_member_roles();

-- Only accounts with the organization role may create an organization (the
-- org owner becomes an event manager for it).
drop policy if exists orgs_owner_insert on organizations;
create policy orgs_owner_insert on organizations
  for insert with check (
    auth.uid() = owner_user_id
    and exists (select 1 from profiles p where p.id = auth.uid() and p.role = 'organization')
  );

-- Org admins must not be able to hand the org to someone else.
create or replace function protect_org_owner()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin()
     and new.owner_user_id is distinct from old.owner_user_id then
    raise exception 'Organization ownership cannot be transferred here' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_protect_owner on organizations;
create trigger organizations_protect_owner
  before update on organizations
  for each row execute function protect_org_owner();

-- ===========================================================================
-- 3. Courses & bundles: authoring is platform-admin only, but `courses_insert`
--    accepted `created_by = auth.uid()` from anyone (incl. anonymous sessions)
--    and `course_can_manage()` then let that creator publish to the public
--    catalog. Authoring is now admin-only at the DB layer.
-- ===========================================================================
create or replace function course_can_manage(target_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select is_admin() and exists (select 1 from courses c where c.id = target_course);
$$;

create or replace function course_bundle_can_manage(target_bundle uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select is_admin() and exists (select 1 from course_bundles b where b.id = target_bundle);
$$;

drop policy if exists courses_insert on courses;
create policy courses_insert on courses
  for insert with check (is_admin());

drop policy if exists course_bundles_insert on course_bundles;
create policy course_bundles_insert on course_bundles
  for insert with check (is_admin());

-- Read: published, or admin (row-own check, keeps INSERT...RETURNING working —
-- see learnings.md #1). Drafts are no longer visible to a non-admin creator.
drop policy if exists courses_public_read on courses;
create policy courses_public_read on courses
  for select using (status = 'published' or is_admin());

drop policy if exists course_bundles_read on course_bundles;
create policy course_bundles_read on course_bundles
  for select using (status = 'published' or is_admin());

-- is_admin(): a deactivated admin must not keep admin powers.
create or replace function is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin' and p.deactivated_at is null
  );
$$;

-- ===========================================================================
-- 4. Verifications: `verifications_own` was FOR ALL, so caregivers could insert
--    their own 'verified' identity/background check and clear admin red flags.
--    Only the service role (Authenticate webhook / admin actions) writes now.
-- ===========================================================================
drop policy if exists verifications_own on verifications;
drop policy if exists verifications_own_read on verifications;
create policy verifications_own_read on verifications
  for select using (auth.uid() = user_id);

-- ===========================================================================
-- 5. caregiver_profiles: date_of_birth + authenticate_user_code were readable
--    by anyone (incl. anon) for published caregivers, and the code was
--    owner-writable (=> copy a victim's code, then pull their ID-document data
--    via checkVerificationStatus). Hide both columns from anon/authenticated
--    reads (the app reads them with the service role), freeze the code for end
--    users, make codes unique, and stop deactivated caregivers republishing.
-- ===========================================================================
do $$
declare
  cols text;
begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
    into cols
  from information_schema.columns
  where table_schema = 'public' and table_name = 'caregiver_profiles'
    and column_name not in ('date_of_birth', 'authenticate_user_code');
  execute 'revoke select on public.caregiver_profiles from anon, authenticated';
  execute format('grant select (%s) on public.caregiver_profiles to anon, authenticated', cols);
end $$;

create or replace function protect_caregiver_profile()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.authenticate_user_code := null;
  else
    new.authenticate_user_code := old.authenticate_user_code;
  end if;
  if new.is_published and (tg_op = 'INSERT' or not old.is_published) then
    if exists (select 1 from profiles p where p.id = new.user_id and p.deactivated_at is not null) then
      raise exception 'This profile cannot be published' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists caregiver_profiles_protect on caregiver_profiles;
create trigger caregiver_profiles_protect
  before insert or update on caregiver_profiles
  for each row execute function protect_caregiver_profile();

do $$
begin
  if exists (
    select authenticate_user_code from caregiver_profiles
    where authenticate_user_code is not null
    group by authenticate_user_code having count(*) > 1
  ) then
    raise notice 'Duplicate authenticate_user_code values exist; unique index NOT created. Resolve duplicates and re-run.';
  else
    create unique index if not exists caregiver_profiles_auth_code_uidx
      on caregiver_profiles (authenticate_user_code) where authenticate_user_code is not null;
  end if;
end $$;

-- Skills: only the course-completion RPC may award the 'trc_course' proof.
create or replace function protect_skill_proof()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.proof = 'trc_course' then
    new.proof := old.proof;
  elsif new.proof = 'trc_course' then
    new.proof := null;
  end if;
  return new;
end;
$$;

drop trigger if exists cg_skill_protect_proof on caregiver_skill_selections;
create trigger cg_skill_protect_proof
  before insert or update on caregiver_skill_selections
  for each row execute function protect_skill_proof();

-- ===========================================================================
-- 6. Reviews: `reviews_own` was FOR ALL (fake 5-star self-reviews, editing real
--    reviewers' text). Reviews are created only via submit_review(); the
--    caregiver may only publish/decline theirs.
-- ===========================================================================
drop policy if exists reviews_own on caregiver_reviews;
drop policy if exists reviews_own_update on caregiver_reviews;
create policy reviews_own_update on caregiver_reviews
  for update using (auth.uid() = caregiver_user_id) with check (auth.uid() = caregiver_user_id);

create or replace function protect_review_update()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if new.status not in ('published', 'declined') and new.status is distinct from old.status then
    raise exception 'Invalid review status' using errcode = '42501';
  end if;
  new.caregiver_user_id := old.caregiver_user_id;
  new.invitation_id     := old.invitation_id;
  new.reviewer_name     := old.reviewer_name;
  new.relationship      := old.relationship;
  new.rating            := old.rating;
  new.body              := old.body;
  new.created_at        := old.created_at;
  return new;
end;
$$;

drop trigger if exists caregiver_reviews_protect on caregiver_reviews;
create trigger caregiver_reviews_protect
  before update on caregiver_reviews
  for each row execute function protect_review_update();

-- ===========================================================================
-- 7. Course enrollments / progress: users could self-enroll in PAID courses,
--    and re-activate a refunded enrollment. End users may only create a free
--    enrollment and only touch last_activity_at; payment fields are
--    service-role only (Stripe webhook / refund).
-- ===========================================================================
create or replace function protect_course_enrollment()
returns trigger language plpgsql set search_path = public as $$
declare
  v_course record;
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    select status, is_free, price_cents into v_course from courses where id = new.course_id;
    if not found or v_course.status <> 'published' then
      raise exception 'Course not available' using errcode = '42501';
    end if;
    if not (v_course.is_free or coalesce(v_course.price_cents, 0) = 0) then
      raise exception 'This course requires purchase' using errcode = '42501';
    end if;
    new.status                   := 'active';
    new.completed_at             := null;
    new.amount_cents             := null;
    new.paid_at                  := null;
    new.stripe_payment_intent_id := null;
    new.cancelled_at             := null;
    new.refunded_amount_cents    := 0;
    return new;
  end if;
  -- UPDATE: only activity timestamps.
  new.user_id                  := old.user_id;
  new.course_id                := old.course_id;
  new.status                   := old.status;
  new.started_at               := old.started_at;
  new.completed_at             := old.completed_at;
  new.created_at               := old.created_at;
  new.amount_cents             := old.amount_cents;
  new.currency                 := old.currency;
  new.paid_at                  := old.paid_at;
  new.stripe_payment_intent_id := old.stripe_payment_intent_id;
  new.cancelled_at             := old.cancelled_at;
  new.refunded_amount_cents    := old.refunded_amount_cents;
  return new;
end;
$$;

drop trigger if exists course_enrollments_protect on course_enrollments;
create trigger course_enrollments_protect
  before insert or update on course_enrollments
  for each row execute function protect_course_enrollment();

-- Progress / revision answers must reference content of the enrolled course,
-- on an enrollment that is still active.
create or replace function check_course_progress_row()
returns trigger language plpgsql set search_path = public as $$
declare
  v_course uuid;
  v_status text;
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  select course_id, status::text into v_course, v_status
    from course_enrollments where id = new.enrollment_id;
  if v_course is null or v_status = 'cancelled' then
    raise exception 'Not enrolled' using errcode = '42501';
  end if;
  if tg_table_name = 'course_module_progress' then
    if not exists (select 1 from course_modules m where m.id = new.module_id and m.course_id = v_course) then
      raise exception 'Module does not belong to this course' using errcode = '42501';
    end if;
  else
    if not exists (
      select 1 from course_revision_options o
      join course_revision_questions q on q.id = o.question_id
      where o.id = new.chosen_option_id and q.id = new.question_id and q.course_id = v_course
    ) then
      raise exception 'Answer does not belong to this course' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists course_module_progress_check on course_module_progress;
create trigger course_module_progress_check
  before insert or update on course_module_progress
  for each row execute function check_course_progress_row();

drop trigger if exists course_revision_answers_check on course_revision_answers;
create trigger course_revision_answers_check
  before insert or update on course_revision_answers
  for each row execute function check_course_progress_row();

-- Quiz answer brute-forcing: cap attempts (still "unlimited" for real learners).
create or replace function limit_quiz_attempts()
returns trigger language plpgsql set search_path = public as $$
begin
  if (select count(*) from course_quiz_attempts
      where enrollment_id = new.enrollment_id
        and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Too many quiz attempts — please wait a bit and try again' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists course_quiz_attempts_limit on course_quiz_attempts;
create trigger course_quiz_attempts_limit
  before insert on course_quiz_attempts
  for each row execute function limit_quiz_attempts();

-- ===========================================================================
-- 8. Event registrations: `event_reg_owner` was FOR ALL, so users could insert
--    themselves as 'confirmed' on paid / approval-required / private / draft
--    events, flip pending->confirmed, and capacity was never enforced.
-- ===========================================================================
-- Definer helpers for the (invoker) registration guards.
create or replace function lock_event_for_registration(target_event uuid)
returns table (status text, visibility text, price_model text, price_cents int,
               requires_approval boolean, waitlist_enabled boolean,
               adult_capacity int, child_capacity int)
language sql volatile security definer set search_path = public as $$
  select e.status::text, e.visibility::text, e.price_model::text, e.price_cents,
         e.requires_approval, e.waitlist_enabled, e.adult_capacity, e.child_capacity
  from events e where e.id = target_event
  for update;
$$;

create or replace function event_active_adult_count(target_event uuid)
returns int language sql stable security definer set search_path = public as $$
  select coalesce(sum(adult_count), 0)::int from event_registrations
  where event_id = target_event and status in ('pending', 'approved', 'confirmed');
$$;

create or replace function caller_has_event_invitation(target_event uuid)
returns boolean language sql stable security definer set search_path = public, auth as $$
  select exists (
    select 1 from event_invitations i, auth.users u
    where u.id = auth.uid()
      and i.event_id = target_event
      and i.status in ('pending', 'accepted')
      and i.expires_at > now()
      and lower(i.email) in (lower(coalesce(u.email, '')), lower(coalesce(u.email_change, '')))
  );
$$;

create or replace function event_session_window(target_event uuid)
returns table (first_start timestamptz, last_end timestamptz)
language sql stable security definer set search_path = public as $$
  select min(starts_at), max(ends_at) from event_sessions where event_id = target_event;
$$;

create or replace function registration_capacity_info(target_reg uuid)
returns table (event_id uuid, reg_status text, checked_in_at timestamptz, child_capacity int)
language sql stable security definer set search_path = public as $$
  select r.event_id, r.status::text, r.checked_in_at, e.child_capacity
  from event_registrations r join events e on e.id = r.event_id
  where r.id = target_reg;
$$;

create or replace function lock_event(target_event uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  perform 1 from events where id = target_event for update;
end;
$$;

create or replace function protect_event_registration()
returns trigger language plpgsql set search_path = public as $$
declare
  v_ev record;
  v_adults int;
  v_first timestamptz;
  v_last timestamptz;
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  -- Event managers act through event_reg_staff_update; trust them on UPDATE.
  if tg_op = 'UPDATE' and event_can_manage(old.event_id) then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Lock the event row so concurrent registrations serialize on capacity.
    select * into v_ev from lock_event_for_registration(new.event_id);
    if v_ev.status is null or v_ev.status <> 'published' then
      raise exception 'Registration is closed for this event' using errcode = '42501';
    end if;
    if v_ev.visibility = 'private' and not caller_has_event_invitation(new.event_id) then
      raise exception 'This event is invitation-only' using errcode = '42501';
    end if;

    -- Status the registrant may start in.
    if new.status = 'waitlisted' then
      if not v_ev.waitlist_enabled then
        raise exception 'This event has no waitlist' using errcode = '42501';
      end if;
    elsif (v_ev.price_model <> 'included' and coalesce(v_ev.price_cents, 0) > 0)
          or v_ev.requires_approval then
      new.status := 'pending';
    elsif new.status not in ('pending', 'confirmed') then
      new.status := 'confirmed';
    end if;

    -- Adult capacity (child capacity is enforced per child row below).
    if v_ev.adult_capacity is not null and new.status <> 'waitlisted' then
      v_adults := event_active_adult_count(new.event_id);
      if v_adults + coalesce(new.adult_count, 0) > v_ev.adult_capacity then
        raise exception 'EVENT_FULL' using errcode = 'P0001';
      end if;
    end if;

    new.approved_at   := null;
    new.cancelled_at  := null;
    new.checked_in_at := null;
    return new;
  end if;

  -- UPDATE by the registrant.
  new.event_id           := old.event_id;
  new.session_id         := old.session_id;
  new.registrant_user_id := old.registrant_user_id;
  new.qr_token           := old.qr_token;
  new.approved_at        := old.approved_at;
  new.adult_count        := old.adult_count;
  new.registered_at      := old.registered_at;
  if new.status is distinct from old.status and new.status <> 'cancelled' then
    raise exception 'Not allowed to change registration status' using errcode = '42501';
  end if;
  if new.checked_in_at is distinct from old.checked_in_at then
    if old.checked_in_at is not null or old.status not in ('confirmed', 'approved') then
      new.checked_in_at := old.checked_in_at;
    else
      select first_start, last_end into v_first, v_last from event_session_window(old.event_id);
      if v_first is not null
         and (now() < v_first - interval '12 hours' or now() > v_last + interval '12 hours') then
        raise exception 'Check-in is only open around the event time' using errcode = 'P0001';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists event_registrations_protect on event_registrations;
create trigger event_registrations_protect
  before insert or update on event_registrations
  for each row execute function protect_event_registration();

-- Per-child rows: own children only, attendance is staff-driven (self check-in
-- may only mark 'attended' on a confirmed registration), child capacity.
create or replace function protect_event_registration_child()
returns trigger language plpgsql set search_path = public as $$
declare
  v_reg record;
  v_count int;
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if manages_registration(coalesce(new.registration_id, old.registration_id)) then
    return new;
  end if;
  select * into v_reg from registration_capacity_info(coalesce(new.registration_id, old.registration_id));

  if new.child_id is not null and (tg_op = 'INSERT' or new.child_id is distinct from old.child_id)
     and not exists (select 1 from children c where c.id = new.child_id and c.parent_user_id = auth.uid()) then
    raise exception 'Unknown child' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    new.attendance_status      := 'registered';
    new.checked_in_at          := null;
    new.checked_out_at         := null;
    new.picked_up_by_pickup_id := null;
    if v_reg.child_capacity is not null and v_reg.reg_status in ('pending', 'approved', 'confirmed') then
      perform lock_event(v_reg.event_id);
      v_count := event_confirmed_child_count(v_reg.event_id);
      if v_count + 1 > v_reg.child_capacity then
        raise exception 'EVENT_FULL' using errcode = 'P0001';
      end if;
    end if;
    return new;
  end if;

  new.registration_id        := old.registration_id;
  new.picked_up_by_pickup_id := old.picked_up_by_pickup_id;
  new.checked_out_at         := old.checked_out_at;
  if new.attendance_status is distinct from old.attendance_status then
    if not (old.attendance_status = 'registered' and new.attendance_status = 'attended'
            and v_reg.reg_status in ('confirmed', 'approved') and v_reg.checked_in_at is not null) then
      new.attendance_status := old.attendance_status;
      new.checked_in_at     := old.checked_in_at;
    end if;
  elsif new.checked_in_at is distinct from old.checked_in_at then
    new.checked_in_at := old.checked_in_at;
  end if;
  return new;
end;
$$;

drop trigger if exists event_registration_children_protect on event_registration_children;
create trigger event_registration_children_protect
  before insert or update on event_registration_children
  for each row execute function protect_event_registration_child();

-- ===========================================================================
-- 9. Events & jobs: creating with someone else's org_id (impersonation), and
--    self-featuring. Org events require org admin rights; event management
--    follows org membership (not the original creator once they leave).
-- ===========================================================================
create or replace function event_can_manage(target_event uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from events e
    where e.id = target_event
      and (is_admin() or (e.org_id is not null and is_org_admin(e.org_id)))
  );
$$;

drop policy if exists events_insert on events;
create policy events_insert on events
  for insert with check (
    is_admin() or (org_id is not null and is_org_admin(org_id) and created_by = auth.uid())
  );

create or replace function protect_event_row()
returns trigger language plpgsql set search_path = public as $$
declare
  v_name text;
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.is_featured := false;
  else
    new.is_featured := old.is_featured;
    new.org_id      := old.org_id;
    new.created_by  := old.created_by;
  end if;
  if new.org_id is not null then
    select name into v_name from organizations where id = new.org_id;
    new.host_type := 'organization';
    new.host_name := coalesce(v_name, new.host_name);
  end if;
  return new;
end;
$$;

drop trigger if exists events_protect on events;
create trigger events_protect
  before insert or update on events
  for each row execute function protect_event_row();

drop policy if exists job_posts_manage on job_posts;
create policy job_posts_manage on job_posts
  for all using (
    (owner_user_id = auth.uid() and (org_id is null or is_org_admin(org_id)))
    or (org_id is not null and is_org_admin(org_id))
    or is_admin()
  )
  with check (
    (owner_user_id = auth.uid() and (org_id is null or is_org_admin(org_id)))
    or (org_id is not null and is_org_admin(org_id))
    or is_admin()
  );

-- Applications: caregivers apply (status 'applied') and may only withdraw.
create or replace function protect_job_application()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() or is_admin() then
    return new;
  end if;
  if job_can_manage(coalesce(new.job_post_id, old.job_post_id)) and auth.uid() <> coalesce(new.caregiver_user_id, old.caregiver_user_id) then
    if tg_op = 'UPDATE' then
      new.job_post_id       := old.job_post_id;
      new.caregiver_user_id := old.caregiver_user_id;
    end if;
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.status := 'applied';
    return new;
  end if;
  new.job_post_id       := old.job_post_id;
  new.caregiver_user_id := old.caregiver_user_id;
  if new.status is distinct from old.status and new.status <> 'withdrawn' then
    raise exception 'Not allowed to change application status' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists job_applications_protect on job_applications;
create trigger job_applications_protect
  before insert or update on job_applications
  for each row execute function protect_job_application();

-- Invitations: the invited caregiver may only respond.
create or replace function protect_job_invitation()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() or is_admin() or job_can_manage(old.job_post_id) then
    return new;
  end if;
  new.job_post_id       := old.job_post_id;
  new.caregiver_user_id := old.caregiver_user_id;
  new.invited_by        := old.invited_by;
  new.message           := old.message;
  new.created_at        := old.created_at;
  if new.status not in ('accepted', 'revoked', 'pending', 'expired') then
    new.status := old.status;
  end if;
  return new;
end;
$$;

drop trigger if exists job_invitations_protect on job_invitations;
create trigger job_invitations_protect
  before update on job_invitations
  for each row execute function protect_job_invitation();

-- ===========================================================================
-- 10. Event messages: spoofed organizer messages / cross-event injection /
--     rewriting the other side's text.
-- ===========================================================================
create or replace function protect_event_message()
returns trigger language plpgsql set search_path = public as $$
begin
  if not is_end_user_caller() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from event_registrations r
                   where r.id = new.registration_id and r.event_id = new.event_id) then
      raise exception 'Registration does not belong to this event' using errcode = '42501';
    end if;
    new.sender_user_id := auth.uid();
    new.sender_role := case when owns_registration(new.registration_id) then 'attendee' else 'organizer' end;
    new.read_at := null;
    return new;
  end if;
  -- UPDATE: only read receipts.
  new.event_id        := old.event_id;
  new.registration_id := old.registration_id;
  new.sender_user_id  := old.sender_user_id;
  new.sender_role     := old.sender_role;
  new.body            := old.body;
  new.created_at      := old.created_at;
  return new;
end;
$$;

drop trigger if exists event_messages_protect on event_messages;
create trigger event_messages_protect
  before insert or update on event_messages
  for each row execute function protect_event_message();

-- ===========================================================================
-- 11. Chat: `conv_participants_self` was FOR ALL => join any conversation by id.
--     Participants are created only by get_or_create_direct_conversation().
-- ===========================================================================
drop policy if exists conv_participants_self on conversation_participants;
drop policy if exists conv_participants_self_update on conversation_participants;
create policy conv_participants_self_update on conversation_participants
  for update using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists conv_participants_self_delete on conversation_participants;
create policy conv_participants_self_delete on conversation_participants
  for delete using (user_id = auth.uid());

create or replace function protect_conversation_participant()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() then
    new.conversation_id := old.conversation_id;
    new.user_id         := old.user_id;
    new.joined_at       := old.joined_at;
  end if;
  return new;
end;
$$;

drop trigger if exists conversation_participants_protect on conversation_participants;
create trigger conversation_participants_protect
  before update on conversation_participants
  for each row execute function protect_conversation_participant();

-- Only onboarded, active accounts can open DMs, and only with active users.
create or replace function get_or_create_direct_conversation(
  other_user uuid,
  ctx_type   text default null,
  ctx_id     uuid default null
)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  me  uuid := auth.uid();
  cid uuid;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;
  if other_user is null or other_user = me then
    raise exception 'invalid other_user';
  end if;
  if not exists (select 1 from profiles p where p.id = me and p.deactivated_at is null
                 and (p.onboarding_completed_at is not null or p.role = 'admin')) then
    raise exception 'Finish setting up your account to send messages' using errcode = '42501';
  end if;
  if not exists (select 1 from profiles p where p.id = other_user and p.deactivated_at is null) then
    raise exception 'invalid other_user';
  end if;

  select c.id into cid
  from conversations c
  where c.kind = 'direct'
    and exists (select 1 from conversation_participants p where p.conversation_id = c.id and p.user_id = me)
    and exists (select 1 from conversation_participants p where p.conversation_id = c.id and p.user_id = other_user)
    and (select count(*) from conversation_participants p where p.conversation_id = c.id) = 2
  limit 1;
  if cid is not null then
    return cid;
  end if;

  insert into conversations (kind, context_type, context_id, created_by)
  values ('direct', ctx_type, ctx_id, me)
  returning id into cid;
  insert into conversation_participants (conversation_id, user_id)
  values (cid, me), (cid, other_user);
  return cid;
end;
$$;

-- ===========================================================================
-- 12. Households: `hm_self` (FOR ALL) + household_for_user(any uid) allowed
--     joining any household as owner, bypassing invites and seat limits.
--     Owners may only add themselves (household creation); everyone else
--     joins through accept_household_invitation().
-- ===========================================================================
create or replace function household_owner_of(target uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select owner_user_id from households where id = target;
$$;

drop policy if exists hm_self on household_members;
drop policy if exists hm_self_read on household_members;
create policy hm_self_read on household_members
  for select using (user_id = auth.uid());

drop policy if exists hm_owner_write on household_members;
drop policy if exists hm_owner_update on household_members;
create policy hm_owner_update on household_members
  for update using (is_household_owner(household_id) or is_admin())
  with check (is_household_owner(household_id) or is_admin());
drop policy if exists hm_owner_delete on household_members;
create policy hm_owner_delete on household_members
  for delete using (is_household_owner(household_id) or is_admin());
drop policy if exists hm_owner_self_insert on household_members;
create policy hm_owner_self_insert on household_members
  for insert with check (
    is_admin()
    or (user_id = auth.uid() and household_owner_of(household_members.household_id) = auth.uid())
  );

create or replace function household_for_user(uid uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select household_id from household_members
  where user_id = uid and status = 'active'
    -- NB: is_end_user_caller() is meaningless inside SECURITY DEFINER; the
    -- service role has no JWT subject, so auth.uid() is null there.
    and (uid = auth.uid() or is_admin() or auth.uid() is null)
  order by joined_at limit 1;
$$;

-- Organization members: org admins can manage existing rows but no longer
-- insert arbitrary users (staff join via accept_staff_invitation()).
drop policy if exists orgmembers_admin_write on organization_members;
drop policy if exists orgmembers_admin_update on organization_members;
create policy orgmembers_admin_update on organization_members
  for update using (is_org_admin(org_id) or is_admin()) with check (is_org_admin(org_id) or is_admin());
drop policy if exists orgmembers_admin_delete on organization_members;
create policy orgmembers_admin_delete on organization_members
  for delete using (is_org_admin(org_id) or is_admin());
drop policy if exists orgmembers_platform_admin_insert on organization_members;
create policy orgmembers_platform_admin_insert on organization_members
  for insert with check (is_admin());

-- ===========================================================================
-- 13. Invitations must match the invited email (token leaks / forwarded links)
--     and seat checks must not race.
-- ===========================================================================
create or replace function caller_email_matches(target_email text)
returns boolean language sql stable security definer set search_path = public, auth as $$
  select exists (
    select 1 from auth.users u
    where u.id = auth.uid()
      and lower(target_email) in (lower(coalesce(u.email, '')), lower(coalesce(u.email_change, '')))
  );
$$;

create or replace function accept_staff_invitation(invite_token uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  inv record;
  uid uuid := auth.uid();
begin
  if uid is null then return null; end if;
  select * into inv from staff_invitations
    where token = invite_token and status = 'pending' and expires_at > now()
    for update;
  if not found then return null; end if;
  if not caller_email_matches(inv.email) then return null; end if;

  insert into organization_members (org_id, user_id, member_role, status)
    values (inv.org_id, uid, 'staff', 'active')
    on conflict (org_id, user_id) do update
      set status = 'active'
      where organization_members.member_role <> 'owner';

  update staff_invitations set status = 'accepted' where id = inv.id;
  return inv.org_id;
end;
$$;

create or replace function accept_household_invitation(invite_token uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  inv record;
  uid uuid := auth.uid();
  active_members int;
  seat_limit int;
begin
  if uid is null then return null; end if;
  select * into inv from household_invitations
    where token = invite_token and status = 'pending' and expires_at > now()
    for update;
  if not found then return null; end if;
  if not caller_email_matches(inv.email) then return null; end if;

  -- Serialize seat accounting per household.
  perform 1 from households where id = inv.household_id for update;

  if exists (select 1 from household_members where household_id = inv.household_id and user_id = uid and status = 'active') then
    update household_invitations set status = 'accepted', accepted_at = now() where id = inv.id;
    return inv.household_id;
  end if;

  seat_limit := household_seat_limit(inv.household_id);
  select count(*) into active_members from household_members
    where household_id = inv.household_id and status = 'active';
  if active_members >= seat_limit then
    return null;
  end if;

  insert into household_members (household_id, user_id, member_role, relation_label, status)
    values (inv.household_id, uid, 'adult', inv.relation_label, 'active')
    on conflict (household_id, user_id) do update set status = 'active', member_role = 'adult';

  update household_invitations set status = 'accepted', accepted_at = now() where id = inv.id;
  perform recompute_entitlement('household', inv.household_id);
  return inv.household_id;
end;
$$;

-- Member lists: only org admins see invited/removed members and emails;
-- staff see active colleagues' names.
create or replace function org_members_list(target_org uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case
    when is_org_admin(target_org) or is_admin() then coalesce((
      select jsonb_agg(jsonb_build_object(
        'userId', p.id,
        'name', coalesce(p.preferred_name, p.first_name, p.email),
        'email', p.email,
        'role', m.member_role,
        'status', m.status
      ) order by m.created_at)
      from organization_members m join profiles p on p.id = m.user_id
      where m.org_id = target_org
    ), '[]'::jsonb)
    when is_org_member(target_org) then coalesce((
      select jsonb_agg(jsonb_build_object(
        'userId', p.id,
        'name', coalesce(p.preferred_name, p.first_name, 'Member'),
        'email', null,
        'role', m.member_role,
        'status', m.status
      ) order by m.created_at)
      from organization_members m join profiles p on p.id = m.user_id
      where m.org_id = target_org and m.status = 'active'
    ), '[]'::jsonb)
    else null end;
$$;

-- ===========================================================================
-- 14. Privileged RPCs callable by anyone (Postgres grants EXECUTE to PUBLIC by
--     default, so the old `grant ... to authenticated` restricted nothing).
-- ===========================================================================
revoke execute on function create_notification(uuid, text, jsonb, text) from public, anon, authenticated;
grant  execute on function create_notification(uuid, text, jsonb, text) to service_role;

revoke execute on function recompute_entitlement(text, uuid) from public, anon, authenticated;
grant  execute on function recompute_entitlement(text, uuid) to service_role;

revoke execute on function cleanup_abandoned_onboarding() from public, anon, authenticated;
grant  execute on function cleanup_abandoned_onboarding() to service_role;

revoke execute on function household_for_user(uuid) from public, anon, authenticated;
grant  execute on function household_for_user(uuid) to service_role;
revoke execute on function lock_event_for_registration(uuid) from public, anon;
revoke execute on function lock_event(uuid) from public, anon;
revoke execute on function event_active_adult_count(uuid) from public, anon;
revoke execute on function caller_has_event_invitation(uuid) from public, anon;
revoke execute on function registration_capacity_info(uuid) from public, anon;
revoke execute on function caller_email_matches(text) from public, anon;
grant  execute on function caller_email_matches(text) to authenticated;

-- Account-only RPCs: not for anonymous-key callers.
revoke execute on function marketplace_caregiver_cards() from public, anon;
revoke execute on function marketplace_family_cards() from public, anon;
revoke execute on function marketplace_conversations() from public, anon;
revoke execute on function conversation_peers(uuid) from public, anon;
revoke execute on function org_members_list(uuid) from public, anon;
revoke execute on function household_members_list(uuid) from public, anon;
revoke execute on function accept_staff_invitation(uuid) from public, anon;
revoke execute on function accept_household_invitation(uuid) from public, anon;
revoke execute on function get_or_create_direct_conversation(uuid, text, uuid) from public, anon;
grant  execute on function get_or_create_direct_conversation(uuid, text, uuid) to authenticated;

-- ===========================================================================
-- 15. Misc
-- ===========================================================================
-- Error log: no spoofed user ids; bounded size.
drop policy if exists "insert_open" on user_error_logs;
drop policy if exists "insert_own" on user_error_logs;
create policy "insert_own" on user_error_logs
  for insert with check (user_id is null or user_id = auth.uid());

-- Home location privacy: marketplace cards return profile lat/lng; store them
-- at ~1 km precision (enough for distance filters, not a street address).
create or replace function round_profile_coords()
returns trigger language plpgsql as $$
begin
  if new.lat is not null then new.lat := round(new.lat::numeric, 2)::double precision; end if;
  if new.lng is not null then new.lng := round(new.lng::numeric, 2)::double precision; end if;
  return new;
end;
$$;

drop trigger if exists profiles_round_coords on profiles;
create trigger profiles_round_coords
  before insert or update of lat, lng on profiles
  for each row execute function round_profile_coords();

update profiles
  set lat = round(lat::numeric, 2)::double precision,
      lng = round(lng::numeric, 2)::double precision
  where lat is not null or lng is not null;

-- ===========================================================================
-- 16. Paid content was readable without paying: course module bodies/videos
--     and resource links (course_modules_read only checked "published"), and
--     paid-event join links (event_locations readable by anon). Hide those
--     columns from direct API reads; serve them through RPCs that check the
--     caller is a manager or has unlocked the content. Outlines (titles,
--     minutes) stay public.
-- ===========================================================================
do $$
declare
  cols text;
begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
  from information_schema.columns
  where table_schema = 'public' and table_name = 'course_modules'
    and column_name not in ('body', 'video_url');
  execute 'revoke select on public.course_modules from anon, authenticated';
  execute format('grant select (%s) on public.course_modules to anon, authenticated', cols);

  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
  from information_schema.columns
  where table_schema = 'public' and table_name = 'course_module_resources'
    and column_name not in ('url', 'file_path');
  execute 'revoke select on public.course_module_resources from anon, authenticated';
  execute format('grant select (%s) on public.course_module_resources to anon, authenticated', cols);

  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
  from information_schema.columns
  where table_schema = 'public' and table_name = 'event_locations'
    and column_name not in ('join_url', 'join_instructions');
  execute 'revoke select on public.event_locations from anon, authenticated';
  execute format('grant select (%s) on public.event_locations to anon, authenticated', cols);
end $$;

-- Manager, free published course, or the caller's active/completed enrollment.
create or replace function course_content_unlocked(target_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select course_can_manage(target_course)
    or exists (select 1 from courses c where c.id = target_course and c.status = 'published'
               and (c.is_free or coalesce(c.price_cents, 0) = 0))
    or exists (select 1 from course_enrollments e
               join courses c on c.id = e.course_id and c.status in ('published', 'archived')
               where e.course_id = target_course and e.user_id = auth.uid()
                 and e.status in ('active', 'completed'));
$$;

-- [{id, body, videoUrl, resources:[{id, url, filePath}]}] or null when locked.
create or replace function course_content(target_course uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when course_content_unlocked(target_course) then (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id,
      'body', m.body,
      'videoUrl', m.video_url,
      'resources', (
        select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'url', r.url, 'filePath', r.file_path)
                                  order by r.position), '[]'::jsonb)
        from course_module_resources r where r.module_id = m.id)
    )), '[]'::jsonb)
    from course_modules m where m.course_id = target_course
  ) else null end;
$$;
grant execute on function course_content(uuid) to anon, authenticated;

-- {joinUrl, joinInstructions} for managers and confirmed/approved registrants.
create or replace function event_join_details(target_event uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when event_can_manage(target_event) or exists (
      select 1 from event_registrations r
      where r.event_id = target_event and r.registrant_user_id = auth.uid()
        and r.status in ('confirmed', 'approved'))
    then (select jsonb_build_object('joinUrl', l.join_url, 'joinInstructions', l.join_instructions)
          from event_locations l where l.event_id = target_event limit 1)
    else null end;
$$;
grant execute on function event_join_details(uuid) to authenticated;
revoke execute on function event_join_details(uuid) from public, anon;

notify pgrst, 'reload schema';
