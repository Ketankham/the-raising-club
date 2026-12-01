-- 0050_org_courses.sql
-- Invited organizations can author courses.
--
-- Product rules (decided 2026-12-01):
--   * A platform admin enables "course author" per organization
--     (organizations.can_author_courses — only admins/service role can set it).
--   * Org owners/admins of an enabled org create and edit their org's courses.
--   * Nothing goes live without review: the org SUBMITS, an admin APPROVES
--     (status -> published) or REQUESTS CHANGES (with a note). Edits to a live
--     org course send it back for re-review (it stays live meanwhile).
--   * Per course audience: 'public' (catalog) or 'org_members' (only the
--     org's active members see it — e.g. internal staff training).
--   * Org courses are FREE (no payout mechanism yet) and can't self-feature.
--   * Org courses show "Offered by <org>" (courses.host_name, kept in sync).
--
-- Enforcement lives here (RLS + invoker guard triggers, as in 0048); the app
-- mirrors it for UX. Idempotent. Run order: 0049 -> 0050.

-- ===========================================================================
-- Columns
-- ===========================================================================
alter table organizations
  add column if not exists can_author_courses boolean not null default false,
  add column if not exists course_author_enabled_at timestamptz;

alter table courses
  add column if not exists org_id        uuid references organizations (id) on delete set null,
  add column if not exists host_name     text,
  add column if not exists audience      text not null default 'public',
  add column if not exists review_status text not null default 'none',
  add column if not exists review_note   text,
  add column if not exists submitted_at  timestamptz,
  add column if not exists submitted_by  uuid,   -- no FK: avoids an ambiguous courses->profiles embed
  add column if not exists reviewed_at   timestamptz,
  add column if not exists reviewed_by   uuid;   -- no FK (same reason)

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'courses_audience_ck') then
    alter table courses add constraint courses_audience_ck check (audience in ('public', 'org_members'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'courses_review_status_ck') then
    alter table courses add constraint courses_review_status_ck
      check (review_status in ('none', 'pending', 'approved', 'changes_requested'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'courses_org_audience_ck') then
    -- Members-only only makes sense for an org course.
    alter table courses add constraint courses_org_audience_ck check (audience = 'public' or org_id is not null);
  end if;
end $$;

create index if not exists courses_org_idx on courses (org_id);
create index if not exists courses_pending_review_idx on courses (submitted_at) where review_status = 'pending';

-- ===========================================================================
-- Helpers (SECURITY DEFINER lookups; safe to call from policies)
-- ===========================================================================
create or replace function org_can_author_courses(target_org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from organizations o where o.id = target_org and o.can_author_courses);
$$;

-- Caller is an owner/admin of an org that may author courses.
create or replace function is_course_author_for(target_org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select target_org is not null and is_org_admin(target_org) and org_can_author_courses(target_org);
$$;

create or replace function org_name_of(target_org uuid)
returns text language sql stable security definer set search_path = public as $$
  select name from organizations where id = target_org;
$$;

create or replace function course_has_enrollments(target_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from course_enrollments e where e.course_id = target_course);
$$;

-- Manage = platform admin, or an author of the course's org.
create or replace function course_can_manage(target_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from courses c
    where c.id = target_course
      and (is_admin() or (c.org_id is not null and is_course_author_for(c.org_id)))
  );
$$;

-- "Public" now means VISIBLE TO THE CALLER as a learner: published, and either
-- catalog-wide or the caller is an active member of the owning org. Every child
-- table's read policy and the learner RPCs go through this.
create or replace function course_is_public(target_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from courses c
    where c.id = target_course
      and c.status = 'published'
      and (c.audience = 'public' or (c.org_id is not null and is_org_member(c.org_id)))
  );
$$;

-- Content unlock (0048 §16) respects audience via course_is_public.
create or replace function course_content_unlocked(target_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select course_can_manage(target_course)
    or (course_is_public(target_course)
        and exists (select 1 from courses c where c.id = target_course
                    and (c.is_free or coalesce(c.price_cents, 0) = 0)))
    or exists (select 1 from course_enrollments e
               join courses c on c.id = e.course_id and c.status in ('published', 'archived')
               where e.course_id = target_course and e.user_id = auth.uid()
                 and e.status in ('active', 'completed'));
$$;

-- ===========================================================================
-- Policies on courses
-- ===========================================================================
drop policy if exists courses_public_read on courses;
create policy courses_public_read on courses
  for select using (
    (status = 'published' and (audience = 'public' or (org_id is not null and is_org_member(org_id))))
    or is_admin()
    -- row-own check (not course_can_manage(id)) so INSERT ... RETURNING works — learnings #1
    or (org_id is not null and is_course_author_for(org_id))
  );

drop policy if exists courses_insert on courses;
create policy courses_insert on courses
  for insert with check (
    is_admin()
    or (org_id is not null and created_by = auth.uid() and is_course_author_for(org_id))
  );
-- courses_manage_write (FOR ALL using course_can_manage) from 0019 still applies.

-- ===========================================================================
-- Guard trigger: what an org author may change (SECURITY INVOKER — see 0048)
-- ===========================================================================
create or replace function protect_org_course()
returns trigger language plpgsql set search_path = public as $$
declare
  content_changed boolean;
begin
  -- Display name always follows the org (also for admin/service writes).
  if new.org_id is not null then
    new.host_name := coalesce(org_name_of(new.org_id), new.host_name);
  end if;

  if not is_end_user_caller() or is_admin() then
    return new;
  end if;

  -- Org courses are free and can't self-feature.
  new.is_free                := true;
  new.price_cents            := 0;
  new.compare_at_price_cents := null;

  if tg_op = 'INSERT' then
    new.status        := 'draft';
    new.review_status := 'none';
    new.review_note   := null;
    new.submitted_at  := null;
    new.submitted_by  := null;
    new.reviewed_at   := null;
    new.reviewed_by   := null;
    new.published_at  := null;
    new.is_featured   := false;
    return new;
  end if;

  -- UPDATE: identity + admin-owned fields are frozen.
  new.org_id       := old.org_id;
  new.created_by   := old.created_by;
  new.is_featured  := old.is_featured;
  new.published_at := old.published_at;
  new.review_note  := old.review_note;
  new.reviewed_at  := old.reviewed_at;
  new.reviewed_by  := old.reviewed_by;

  -- Only an admin publishes. Authors may unpublish (draft) or archive.
  if new.status = 'published' and old.status <> 'published' then
    new.status := old.status;
  end if;

  -- Review state: authors may submit (-> pending) or withdraw (pending -> none).
  if new.review_status is distinct from old.review_status then
    if new.review_status = 'pending' then
      new.submitted_at := now();
      new.submitted_by := auth.uid();
    elsif new.review_status = 'none' and old.review_status = 'pending' then
      new.submitted_at := null;
    else
      new.review_status := old.review_status;
    end if;
  else
    new.submitted_at := old.submitted_at;
    new.submitted_by := old.submitted_by;
  end if;

  -- Editing a LIVE course sends it back for re-review (it stays published).
  if old.status = 'published' and new.status = 'published' then
    content_changed :=
         new.title is distinct from old.title
      or new.subtitle is distinct from old.subtitle
      or new.summary is distinct from old.summary
      or new.description is distinct from old.description
      or new.cover_image_url is distinct from old.cover_image_url
      or new.intro_video_url is distinct from old.intro_video_url
      or new.category_id is distinct from old.category_id
      or new.approach_id is distinct from old.approach_id
      or new.care_type is distinct from old.care_type
      or new.age_min_months is distinct from old.age_min_months
      or new.age_max_months is distinct from old.age_max_months
      or new.mode is distinct from old.mode
      or new.skip_to_cert_enabled is distinct from old.skip_to_cert_enabled
      or new.audience is distinct from old.audience
      or new.updated_at is distinct from old.updated_at;  -- touched by a child-table edit (below)
    if content_changed and new.review_status <> 'pending' then
      new.review_status := 'pending';
      new.submitted_at  := now();
      new.submitted_by  := auth.uid();
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists courses_protect_org on courses;
create trigger courses_protect_org
  before insert or update on courses
  for each row execute function protect_org_course();

-- Authors can delete only courses nobody has enrolled in (archive otherwise),
-- so learner progress and certificates are never cascaded away.
create or replace function protect_course_delete()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() and course_has_enrollments(old.id) then
    raise exception 'This course has learners — archive it instead of deleting' using errcode = '42501';
  end if;
  return old;
end;
$$;

drop trigger if exists courses_protect_delete on courses;
create trigger courses_protect_delete
  before delete on courses
  for each row execute function protect_course_delete();

-- A content edit (chapters, modules, quiz, ...) by an author on a LIVE org
-- course touches the parent row, which flips it to re-review above.
create or replace function flag_course_rereview()
returns trigger language plpgsql set search_path = public as $$
declare
  cid uuid := coalesce(new.course_id, old.course_id);
begin
  if is_end_user_caller() and not is_admin() then
    -- clock_timestamp(): always differs from the stored value, even within one transaction.
    update courses set updated_at = clock_timestamp()
      where id = cid and status = 'published' and org_id is not null and review_status <> 'pending';
  end if;
  return coalesce(new, old);
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'course_chapters', 'course_modules', 'course_module_resources',
    'course_revision_questions', 'course_revision_options',
    'course_quizzes', 'course_quiz_questions', 'course_quiz_options',
    'course_skills', 'course_certificate_config'
  ] loop
    execute format('drop trigger if exists %I on %I', t || '_flag_rereview', t);
    execute format(
      'create trigger %I after insert or update or delete on %I for each row execute function flag_course_rereview()',
      t || '_flag_rereview', t);
  end loop;
end $$;

-- ===========================================================================
-- Only platform admins (or the service role) can grant course authoring.
-- ===========================================================================
create or replace function protect_org_course_flag()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() then
    new.can_author_courses       := old.can_author_courses;
    new.course_author_enabled_at := old.course_author_enabled_at;
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_protect_course_flag on organizations;
create trigger organizations_protect_course_flag
  before update on organizations
  for each row execute function protect_org_course_flag();

create or replace function protect_org_course_flag_insert()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() then
    new.can_author_courses       := false;
    new.course_author_enabled_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_protect_course_flag_insert on organizations;
create trigger organizations_protect_course_flag_insert
  before insert on organizations
  for each row execute function protect_org_course_flag_insert();

-- Org renamed -> course "Offered by" follows.
create or replace function sync_course_host_name()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.name is distinct from old.name then
    update courses set host_name = new.name where org_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_sync_course_host on organizations;
create trigger organizations_sync_course_host
  after update of name on organizations
  for each row execute function sync_course_host_name();

-- ===========================================================================
-- Grants (0048 §14 convention)
-- ===========================================================================
revoke execute on function course_has_enrollments(uuid) from public, anon;
revoke execute on function org_name_of(uuid) from public, anon;

-- ===========================================================================
-- Notification types
-- ===========================================================================
insert into notification_types
  (key, category, name, description, inapp_enabled, email_enabled,
   inapp_title, inapp_body, email_subject, email_body, available_vars, sort_order)
values
  ('course.author_enabled', 'courses', 'Course authoring enabled',
   'An admin enabled course authoring for the recipient''s organization.', true, false,
   'You can now create courses',
   '{{org_name}} can now create courses on The Raising Club. Drafts are reviewed by our team before they go live.',
   '', '', '[{"token":"org_name","label":"Organization name"}]'::jsonb, 90),
  ('course.review_submitted', 'courses', 'Course submitted for review',
   'Sent to admins when an organization submits a course.', true, false,
   'Course submitted for review',
   '{{org_name}} submitted “{{course_title}}” for review.',
   '', '', '[{"token":"org_name","label":"Organization name"},{"token":"course_title","label":"Course title"}]'::jsonb, 91),
  ('course.review_approved', 'courses', 'Course approved',
   'Sent to the submitter when an admin approves their course.', true, false,
   'Your course is live',
   '“{{course_title}}” was approved and is now published.',
   '', '', '[{"token":"course_title","label":"Course title"}]'::jsonb, 92),
  ('course.review_changes', 'courses', 'Course changes requested',
   'Sent to the submitter when an admin requests changes.', true, false,
   'Changes requested on your course',
   'An admin asked for changes to “{{course_title}}”: {{note}}',
   '', '', '[{"token":"course_title","label":"Course title"},{"token":"note","label":"Reviewer note"}]'::jsonb, 93)
on conflict (key) do nothing;

notify pgrst, 'reload schema';
