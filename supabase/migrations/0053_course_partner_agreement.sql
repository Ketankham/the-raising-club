-- 0053_course_partner_agreement.sql
-- In-app click-through "Course Partner Agreement".
--
--   * partner_agreement_versions: the agreement text, versioned; exactly one is
--     current. A new version (or a change to an org's commission) requires the
--     org OWNER to accept again before the org can create or price courses, and
--     before its paid courses can be bought.
--   * org_agreement_acceptances: the evidence — who accepted, when, which
--     version (and a SHA-256 of its exact text), the commission % shown, IP and
--     user agent. Written only by the server (service role) so the IP can't be
--     forged; append-only.
--
-- ⚠ The seeded v1 text is a DRAFT for legal review — replace it (insert a new
--   version and mark it current) before inviting real partners.
--
-- Idempotent. Run order: 0052 -> 0053.

create extension if not exists pgcrypto;

create table if not exists partner_agreement_versions (
  version      text primary key,              -- e.g. '2026-12-01'
  title        text not null,
  body         text not null,                 -- Markdown-ish plain text shown to the owner
  body_sha256  text not null,
  is_current   boolean not null default false,
  effective_at timestamptz not null default now(),
  created_at   timestamptz not null default now()
);
create unique index if not exists partner_agreement_one_current
  on partner_agreement_versions (is_current) where is_current;

create table if not exists org_agreement_acceptances (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references organizations (id) on delete cascade,
  version           text not null references partner_agreement_versions (version),
  body_sha256       text not null,
  commission_pct    numeric(5,2) not null,
  accepted_by       uuid not null,             -- auth user id (no FK: evidence must survive)
  accepted_by_name  text,
  accepted_by_email text,
  accepted_at       timestamptz not null default now(),
  ip_address        text,
  user_agent        text
);
create index if not exists org_agreement_acc_org_idx on org_agreement_acceptances (org_id, accepted_at desc);

alter table partner_agreement_versions enable row level security;
alter table org_agreement_acceptances enable row level security;

drop policy if exists partner_agreement_read on partner_agreement_versions;
create policy partner_agreement_read on partner_agreement_versions for select to authenticated using (true);
drop policy if exists partner_agreement_admin on partner_agreement_versions;
create policy partner_agreement_admin on partner_agreement_versions for all using (is_admin()) with check (is_admin());

drop policy if exists org_agreement_acc_read on org_agreement_acceptances;
create policy org_agreement_acc_read on org_agreement_acceptances
  for select using (is_admin() or is_org_admin(org_id));
-- No insert/update/delete policies: the accept server action writes with the
-- service role; nobody (not even admins) edits evidence through the API.

-- Keep body_sha256 honest.
-- pgcrypto lives in the `extensions` schema on Supabase (public locally).
create or replace function set_agreement_hash()
returns trigger language plpgsql set search_path = public, extensions as $$
begin
  new.body_sha256 := encode(digest(new.body, 'sha256'), 'hex');
  return new;
end;
$$;
drop trigger if exists partner_agreement_hash on partner_agreement_versions;
create trigger partner_agreement_hash
  before insert or update of body on partner_agreement_versions
  for each row execute function set_agreement_hash();

-- Accepted the CURRENT version at the org's CURRENT commission?
create or replace function org_has_current_agreement(target_org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1
      from org_agreement_acceptances a
      join partner_agreement_versions v on v.version = a.version and v.is_current
      join organizations o on o.id = a.org_id
     where a.org_id = target_org
       and a.body_sha256 = v.body_sha256
       and a.commission_pct = o.course_commission_pct
  );
$$;
revoke execute on function org_has_current_agreement(uuid) from public, anon;
grant execute on function org_has_current_agreement(uuid) to authenticated;

-- Creating a course requires the current agreement.
drop policy if exists courses_insert on courses;
create policy courses_insert on courses
  for insert with check (
    is_admin()
    or (org_id is not null and created_by = auth.uid()
        and is_course_author_for(org_id) and org_has_current_agreement(org_id))
  );

-- Setting a paid price requires it too (free edits stay possible meanwhile).
create or replace function require_agreement_for_price()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() and new.org_id is not null
     and not new.is_free
     and (tg_op = 'INSERT' or new.price_cents is distinct from old.price_cents or new.is_free is distinct from old.is_free)
     and not org_has_current_agreement(new.org_id) then
    raise exception 'Accept the current Course Partner Agreement before pricing courses' using errcode = '42501';
  end if;
  return new;
end;
$$;
-- "courses_require_agreement" sorts after courses_protect_org, so it sees the
-- final price (a live-course proposal leaves the live price unchanged).
drop trigger if exists courses_require_agreement on courses;
create trigger courses_require_agreement
  before insert or update on courses
  for each row execute function require_agreement_for_price();

-- Notification types for the agreement flow.
insert into notification_types
  (key, category, name, description, inapp_enabled, email_enabled,
   inapp_title, inapp_body, email_subject, email_body, available_vars, sort_order)
values
  ('course.agreement_required', 'courses', 'Partner agreement needs acceptance',
   'Sent to an org owner when course authoring is enabled, the agreement changes, or their commission changes.', true, false,
   'Please review the Course Partner Agreement',
   'To create and sell courses, {{org_name}}''s owner needs to accept the Course Partner Agreement ({{commission_pct}}% platform fee).',
   '', '', '[{"token":"org_name","label":"Organization name"},{"token":"commission_pct","label":"Commission %"}]'::jsonb, 94)
on conflict (key) do nothing;

-- Mention the agreement in the "enabled" message (only if admins haven't edited it).
update notification_types
   set inapp_body = '{{org_name}} can now create courses on The Raising Club. Your organization''s owner first needs to accept the Course Partner Agreement on the Courses page. Courses are reviewed by our team before they go live.'
 where key = 'course.author_enabled'
   and inapp_body = '{{org_name}} can now create courses on The Raising Club. Drafts are reviewed by our team before they go live.';

-- ===========================================================================
-- v1 DRAFT text (for legal review)
-- ===========================================================================
insert into partner_agreement_versions (version, title, body, body_sha256, is_current)
values ('2026-12-01', 'Course Partner Agreement', $agreement$
DRAFT — FOR LEGAL REVIEW BEFORE USE

This Course Partner Agreement ("Agreement") is between The Raising Club ("TRC", "we") and the organization accepting it ("Partner", "you"). By selecting "I agree", the person accepting confirms they are authorized to bind the Partner.

1. What this covers
You may create courses ("Courses") on The Raising Club platform and offer them free or for a price, to the public catalog or only to your organization's members, as the platform allows.

2. Your content
You own your Courses. You grant TRC a non-exclusive, worldwide, royalty-free license to host, display, reproduce, adapt for display, promote and distribute your Courses and your organization's name and logo on the platform and in TRC marketing for as long as they are offered, and afterwards for learners who already enrolled. You confirm you have all rights needed for everything in your Courses (text, video, images, music, trademarks) and that they do not infringe anyone's rights.

3. Content standards and review
Courses must be accurate, safe and appropriate for professionals and families caring for young children, and must comply with applicable law and TRC's content guidelines. TRC reviews every Course and every change to a live Course's price before it is published, and may decline, unpublish or remove any Course at its discretion.

4. Certificates and skills
Learners who complete a Course may receive a certificate showing both TRC and your organization, and skills associated with the Course. Certificates recognize completion of coursework and do not confer a professional license.

5. Pricing
You choose whether each Course is free or paid. Paid Courses are priced in US dollars between $5 and $500. Price changes to a live Course take effect only after TRC approval.

6. Payments, platform fee and payouts
TRC collects all payments from learners. TRC retains a platform fee equal to the commission percentage shown when you accepted this Agreement (the "Platform Fee") on the amount paid, net of refunds. The remainder ("Partner Share") is paid to you by TRC, normally monthly, by the method TRC reasonably chooses. Refunds issued after a payout are deducted from your next payout; a negative balance carries forward. TRC may withhold payment of amounts subject to dispute, chargeback or suspected fraud.

7. Refunds
Learners may cancel a paid Course within 48 hours of purchase for a full refund, and TRC may issue other refunds required by law or to resolve disputes. Refunds reduce the Partner Share.

8. Taxes
You are responsible for taxes on your Partner Share. TRC may request tax information (for example a W-9) before paying you and may withhold payouts until it is provided.

9. Changes
TRC may update this Agreement or your Platform Fee. Updated terms apply only after you accept them in the app; until then you will not be able to create new Courses or sell paid Courses at the new terms.

10. Term and termination
Either party may end this Agreement at any time. When it ends, your Courses are removed from sale; learners already enrolled keep access, and TRC pays any Partner Share owed after refund windows close.

11. Liability
The platform is provided "as is". To the extent permitted by law, neither party is liable for indirect or consequential damages, and TRC's total liability under this Agreement is limited to the Platform Fees it received from your Courses in the 12 months before the claim. You will indemnify TRC against third-party claims arising from your Courses.

12. General
This Agreement is governed by the laws of [STATE / COUNTRY]. It is the entire agreement about selling Courses on the platform and supersedes earlier discussions on that topic.
$agreement$, '', true)
on conflict (version) do nothing;

notify pgrst, 'reload schema';
