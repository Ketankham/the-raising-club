-- 0052_org_course_pricing.sql
-- Organizations can price their courses; TRC collects, keeps a commission and
-- pays organizations out manually. Admins see registrations + money per course
-- per organization.
--
-- Rules (decided 2026-12-01):
--   * Paid org courses: USD, $5–$500. Members-only courses stay free.
--   * Commission: per organization (default 20%), admin-only. Each sale
--     snapshots the rate in force when it was paid.
--   * A price change on a LIVE course is held as a proposal; the live price
--     only changes when an admin approves (it never changes silently).
--   * Paid org courses don't grant "team seats" (app: courses/fulfillment.ts).
--   * Refunds after a payout reduce the org's balance (carried to next payout).
--
-- course_sales is the money ledger: one row per Stripe payment, written by a
-- trigger on course_enrollments (fulfilment/refund code is unchanged), so a
-- re-purchase after a refund can't overwrite an earlier sale's history.
--
-- Idempotent. Run order: 0051 -> 0052.

-- ===========================================================================
-- Commission per organization (admin-only)
-- ===========================================================================
alter table organizations
  add column if not exists course_commission_pct numeric(5,2) not null default 20;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'organizations_commission_ck') then
    alter table organizations add constraint organizations_commission_ck
      check (course_commission_pct >= 0 and course_commission_pct <= 100);
  end if;
end $$;

create or replace function protect_org_course_flag()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() then
    new.can_author_courses       := old.can_author_courses;
    new.course_author_enabled_at := old.course_author_enabled_at;
    new.course_commission_pct    := old.course_commission_pct;
  end if;
  return new;
end;
$$;

create or replace function protect_org_course_flag_insert()
returns trigger language plpgsql set search_path = public as $$
begin
  if is_end_user_caller() and not is_admin() then
    new.can_author_courses       := false;
    new.course_author_enabled_at := null;
    new.course_commission_pct    := 20;
  end if;
  return new;
end;
$$;

-- ===========================================================================
-- Course price rules + proposed (pending) price for live courses
-- ===========================================================================
alter table courses
  add column if not exists proposed_is_free boolean,
  add column if not exists proposed_price_cents integer,
  add column if not exists proposed_compare_at_price_cents integer;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'courses_org_price_ck') then
    alter table courses add constraint courses_org_price_ck check (
      org_id is null
      or (is_free and price_cents = 0)
      or (not is_free and price_cents between 500 and 50000 and currency = 'usd')
    );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'courses_members_only_free_ck') then
    alter table courses add constraint courses_members_only_free_ck
      check (audience = 'public' or (is_free and price_cents = 0));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'courses_proposed_price_ck') then
    alter table courses add constraint courses_proposed_price_ck check (
      proposed_is_free is null
      or (proposed_is_free and coalesce(proposed_price_cents, 0) = 0)
      or (not proposed_is_free and proposed_price_cents between 500 and 50000)
    );
  end if;
end $$;

-- Replaces 0050's guard: org courses may now be priced (within the rules
-- above), live price changes become proposals, and price edits trigger review.
create or replace function protect_org_course()
returns trigger language plpgsql set search_path = public as $$
declare
  content_changed boolean;
  price_changed   boolean;
begin
  if new.org_id is not null then
    new.host_name := coalesce(org_name_of(new.org_id), new.host_name);
  end if;

  if not is_end_user_caller() or is_admin() then
    return new;
  end if;

  new.currency := 'usd';
  if new.is_free then
    new.price_cents := 0;
    new.compare_at_price_cents := null;
  end if;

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
    new.proposed_is_free := null;
    new.proposed_price_cents := null;
    new.proposed_compare_at_price_cents := null;
    return new;
  end if;

  new.org_id       := old.org_id;
  new.created_by   := old.created_by;
  new.is_featured  := old.is_featured;
  new.published_at := old.published_at;
  new.review_note  := old.review_note;
  new.reviewed_at  := old.reviewed_at;
  new.reviewed_by  := old.reviewed_by;

  if new.status = 'published' and old.status <> 'published' then
    new.status := old.status;
  end if;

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

  price_changed :=
       new.is_free is distinct from old.is_free
    or new.price_cents is distinct from old.price_cents
    or new.compare_at_price_cents is distinct from old.compare_at_price_cents;

  if old.status = 'published' and new.status = 'published' then
    -- Live course: a new price waits for an admin; learners keep paying the old one.
    if price_changed then
      new.proposed_is_free                := new.is_free;
      new.proposed_price_cents            := new.price_cents;
      new.proposed_compare_at_price_cents := new.compare_at_price_cents;
      new.is_free                := old.is_free;
      new.price_cents            := old.price_cents;
      new.compare_at_price_cents := old.compare_at_price_cents;
    else
      new.proposed_is_free                := old.proposed_is_free;
      new.proposed_price_cents            := old.proposed_price_cents;
      new.proposed_compare_at_price_cents := old.proposed_compare_at_price_cents;
    end if;

    content_changed := price_changed
      or new.title is distinct from old.title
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
      or new.updated_at is distinct from old.updated_at;
    if content_changed and new.review_status <> 'pending' then
      new.review_status := 'pending';
      new.submitted_at  := now();
      new.submitted_by  := auth.uid();
    end if;
  else
    -- Draft/archived: the price is reviewed as part of the next approval.
    new.proposed_is_free := null;
    new.proposed_price_cents := null;
    new.proposed_compare_at_price_cents := null;
  end if;
  return new;
end;
$$;

-- ===========================================================================
-- course_sales: the money ledger (one row per Stripe payment)
-- ===========================================================================
create table if not exists course_sales (
  id                       uuid primary key default gen_random_uuid(),
  stripe_payment_intent_id text not null unique,
  enrollment_id            uuid references course_enrollments (id) on delete set null,
  course_id                uuid not null references courses (id) on delete restrict,
  user_id                  uuid references profiles (id) on delete set null,
  org_id                   uuid references organizations (id) on delete set null,  -- null = TRC's own course
  amount_cents             integer not null check (amount_cents >= 0),
  currency                 text not null default 'usd',
  commission_pct           numeric(5,2),          -- snapshot when paid; null for TRC courses
  refunded_amount_cents    integer not null default 0 check (refunded_amount_cents >= 0),
  paid_at                  timestamptz not null,
  refunded_at              timestamptz,
  created_at               timestamptz not null default now()
);
create index if not exists course_sales_org_idx on course_sales (org_id, paid_at);
create index if not exists course_sales_course_idx on course_sales (course_id);

alter table course_sales enable row level security;
drop policy if exists course_sales_admin_read on course_sales;
create policy course_sales_admin_read on course_sales for select using (is_admin());
-- No write policies: only the trigger below (definer) and the service role write.

create or replace function record_course_sale()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_org uuid;
  v_pct numeric(5,2);
begin
  if new.stripe_payment_intent_id is null or new.paid_at is null or coalesce(new.amount_cents, 0) <= 0 then
    return new;
  end if;

  if tg_op = 'INSERT' or new.stripe_payment_intent_id is distinct from old.stripe_payment_intent_id then
    select c.org_id, o.course_commission_pct into v_org, v_pct
      from courses c left join organizations o on o.id = c.org_id
     where c.id = new.course_id;
    insert into course_sales (stripe_payment_intent_id, enrollment_id, course_id, user_id, org_id,
                              amount_cents, currency, commission_pct, refunded_amount_cents, paid_at)
    values (new.stripe_payment_intent_id, new.id, new.course_id, new.user_id, v_org,
            new.amount_cents, coalesce(new.currency, 'usd'), case when v_org is null then null else v_pct end,
            coalesce(new.refunded_amount_cents, 0), new.paid_at)
    on conflict (stripe_payment_intent_id) do nothing;
  elsif new.refunded_amount_cents is distinct from old.refunded_amount_cents then
    update course_sales
       set refunded_amount_cents = coalesce(new.refunded_amount_cents, 0),
           refunded_at = case when coalesce(new.refunded_amount_cents, 0) > 0 then coalesce(refunded_at, now()) else null end
     where stripe_payment_intent_id = new.stripe_payment_intent_id;
  end if;
  return new;
end;
$$;

drop trigger if exists course_enrollments_record_sale on course_enrollments;
create trigger course_enrollments_record_sale
  after insert or update on course_enrollments
  for each row execute function record_course_sale();

-- Backfill existing paid purchases (current commission as best-known rate).
insert into course_sales (stripe_payment_intent_id, enrollment_id, course_id, user_id, org_id,
                          amount_cents, currency, commission_pct, refunded_amount_cents, paid_at, refunded_at)
select e.stripe_payment_intent_id, e.id, e.course_id, e.user_id, c.org_id,
       e.amount_cents, coalesce(e.currency, 'usd'),
       case when c.org_id is null then null else o.course_commission_pct end,
       coalesce(e.refunded_amount_cents, 0), e.paid_at,
       case when coalesce(e.refunded_amount_cents, 0) > 0 then e.cancelled_at end
  from course_enrollments e
  join courses c on c.id = e.course_id
  left join organizations o on o.id = c.org_id
 where e.stripe_payment_intent_id is not null and e.paid_at is not null and coalesce(e.amount_cents, 0) > 0
on conflict (stripe_payment_intent_id) do nothing;

-- ===========================================================================
-- Manual payouts to organizations
-- ===========================================================================
create table if not exists org_payouts (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references organizations (id) on delete restrict,
  amount_cents integer not null check (amount_cents <> 0),   -- negative = clawback/adjustment
  currency     text not null default 'usd',
  paid_on      date not null default current_date,
  reference    text,                                          -- bank/transfer reference
  notes        text,
  created_by   uuid,                                          -- no FK: avoids ambiguous embeds
  created_at   timestamptz not null default now()
);
create index if not exists org_payouts_org_idx on org_payouts (org_id, paid_on);

alter table org_payouts enable row level security;
drop policy if exists org_payouts_admin on org_payouts;
create policy org_payouts_admin on org_payouts for all using (is_admin()) with check (is_admin());
drop policy if exists org_payouts_org_read on org_payouts;
create policy org_payouts_org_read on org_payouts for select using (is_org_admin(org_id));

-- ===========================================================================
-- Reporting RPCs (SECURITY DEFINER, explicit authorization inside)
-- Money is net of refunds; commission and org share are computed per sale with
-- the rate snapshotted at payment time.
-- ===========================================================================

-- Per course: registrations + money. Admin: all courses (TRC's and every org's).
create or replace function admin_course_revenue()
returns table (
  course_id uuid, title text, slug text, status text, org_id uuid, org_name text,
  registrations bigint, paid_registrations bigint, cancelled_registrations bigint,
  gross_cents bigint, refunded_cents bigint, net_cents bigint,
  commission_cents bigint, org_share_cents bigint
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Forbidden' using errcode = '42501';
  end if;
  return query
  select c.id, c.title, c.slug, c.status::text, c.org_id, c.host_name,
         coalesce(en.total, 0), coalesce(s.paid, 0), coalesce(en.cancelled, 0),
         coalesce(s.gross, 0), coalesce(s.refunded, 0), coalesce(s.gross - s.refunded, 0),
         coalesce(s.commission, 0),
         case when c.org_id is null then 0 else coalesce(s.gross - s.refunded - s.commission, 0) end
    from courses c
    left join (
      select e.course_id,
             count(*) filter (where e.status <> 'cancelled') as total,
             count(*) filter (where e.status = 'cancelled')  as cancelled
        from course_enrollments e group by e.course_id
    ) en on en.course_id = c.id
    left join (
      select cs.course_id,
             count(*) as paid,
             sum(cs.amount_cents)::bigint as gross,
             sum(cs.refunded_amount_cents)::bigint as refunded,
             sum(case when cs.org_id is null then cs.amount_cents - cs.refunded_amount_cents
                      else round((cs.amount_cents - cs.refunded_amount_cents) * coalesce(cs.commission_pct, 0) / 100.0) end)::bigint as commission
        from course_sales cs group by cs.course_id
    ) s on s.course_id = c.id
   order by c.host_name nulls first, c.title;
end;
$$;

-- Per organization: totals, payouts and balance owed.
create or replace function admin_org_balances()
returns table (
  org_id uuid, org_name text, commission_pct numeric, courses bigint, registrations bigint,
  paid_registrations bigint, gross_cents bigint, refunded_cents bigint, net_cents bigint,
  commission_cents bigint, org_share_cents bigint, paid_out_cents bigint, balance_cents bigint
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Forbidden' using errcode = '42501';
  end if;
  return query
  select o.id, o.name, o.course_commission_pct,
         (select count(*) from courses c where c.org_id = o.id),
         (select count(*) from course_enrollments e join courses c on c.id = e.course_id
           where c.org_id = o.id and e.status <> 'cancelled'),
         coalesce(s.paid, 0), coalesce(s.gross, 0), coalesce(s.refunded, 0),
         coalesce(s.gross - s.refunded, 0), coalesce(s.commission, 0),
         coalesce(s.gross - s.refunded - s.commission, 0),
         coalesce(p.paid_out, 0),
         coalesce(s.gross - s.refunded - s.commission, 0) - coalesce(p.paid_out, 0)
    from organizations o
    left join (
      select cs.org_id, count(*) as paid,
             sum(cs.amount_cents)::bigint as gross,
             sum(cs.refunded_amount_cents)::bigint as refunded,
             sum(round((cs.amount_cents - cs.refunded_amount_cents) * coalesce(cs.commission_pct, 0) / 100.0))::bigint as commission
        from course_sales cs where cs.org_id is not null group by cs.org_id
    ) s on s.org_id = o.id
    left join (select op.org_id, sum(op.amount_cents)::bigint as paid_out from org_payouts op group by op.org_id) p
      on p.org_id = o.id
   where o.can_author_courses or exists (select 1 from courses c where c.org_id = o.id)
   order by o.name;
end;
$$;

-- An organization's own earnings (owners/admins of that org, or platform admins).
create or replace function org_course_earnings(target_org uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  result jsonb;
begin
  if not (is_admin() or is_org_admin(target_org)) then
    raise exception 'Forbidden' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'commissionPct', o.course_commission_pct,
    'courses', coalesce((
      select jsonb_agg(jsonb_build_object(
        'courseId', c.id, 'title', c.title, 'slug', c.slug,
        'registrations', (select count(*) from course_enrollments e where e.course_id = c.id and e.status <> 'cancelled'),
        'paidRegistrations', (select count(*) from course_sales cs where cs.course_id = c.id),
        'netCents', (select coalesce(sum(cs.amount_cents - cs.refunded_amount_cents), 0) from course_sales cs where cs.course_id = c.id),
        'orgShareCents', (select coalesce(sum((cs.amount_cents - cs.refunded_amount_cents)
                              - round((cs.amount_cents - cs.refunded_amount_cents) * coalesce(cs.commission_pct, 0) / 100.0)), 0)
                            from course_sales cs where cs.course_id = c.id)
      ) order by c.title)
      from courses c where c.org_id = o.id), '[]'::jsonb),
    'paidOutCents', (select coalesce(sum(op.amount_cents), 0) from org_payouts op where op.org_id = o.id),
    'payouts', coalesce((
      select jsonb_agg(jsonb_build_object('amountCents', op.amount_cents, 'paidOn', op.paid_on, 'reference', op.reference)
                       order by op.paid_on desc)
      from org_payouts op where op.org_id = o.id), '[]'::jsonb)
  ) into result
  from organizations o where o.id = target_org;
  return result;
end;
$$;

revoke execute on function admin_course_revenue() from public, anon;
revoke execute on function admin_org_balances() from public, anon;
revoke execute on function org_course_earnings(uuid) from public, anon;
revoke execute on function record_course_sale() from public, anon, authenticated;

notify pgrst, 'reload schema';
