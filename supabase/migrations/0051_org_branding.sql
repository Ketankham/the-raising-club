-- 0051_org_branding.sql
-- Organization branding on public course pages + "filter by organization".
--
--   * organizations.logo_url / tagline / website_url — set by the org's
--     owners/admins from Settings (logo uploaded to the `org-branding` bucket).
--   * organizations.slug — stable, URL-safe handle for /courses?org=<slug>.
--     Set automatically; only platform admins can change it.
--   * courses.host_logo_url / host_slug / host_website_url / host_tagline —
--     denormalized copies (like host_name in 0050), because visitors can't read
--     the organizations table (RLS: members only). Kept in sync by triggers.
--
-- Idempotent. Run order: 0050 -> 0051.

-- ===========================================================================
-- Columns + constraints
-- ===========================================================================
alter table organizations
  add column if not exists logo_url    text,
  add column if not exists tagline     text,
  add column if not exists website_url text,
  add column if not exists slug        text;

alter table courses
  add column if not exists host_logo_url    text,
  add column if not exists host_slug        text,
  add column if not exists host_website_url text,
  add column if not exists host_tagline     text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'organizations_website_url_ck') then
    alter table organizations add constraint organizations_website_url_ck
      check (website_url is null or (website_url ~* '^https?://[^\s<>"]+$' and length(website_url) <= 300));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'organizations_tagline_ck') then
    alter table organizations add constraint organizations_tagline_ck
      check (tagline is null or length(tagline) <= 140);
  end if;
  -- Logos must live in our own bucket (no hot-linked / tracking images).
  if not exists (select 1 from pg_constraint where conname = 'organizations_logo_url_ck') then
    alter table organizations add constraint organizations_logo_url_ck
      check (logo_url is null or (logo_url ~ '^https://[^\s<>"]+/storage/v1/object/public/org-branding/[^\s<>"]+$'));
  end if;
end $$;

-- ===========================================================================
-- Slugs: "sunrise-montessori", "sunrise-montessori-2", ...
-- ===========================================================================
create or replace function org_slug_base(name text)
returns text language sql immutable as $$
  select coalesce(nullif(trim(both '-' from left(regexp_replace(lower(coalesce(name, '')), '[^a-z0-9]+', '-', 'g'), 50)), ''), 'org');
$$;

-- SECURITY DEFINER: must see EVERY org's slug (end users only see their own
-- orgs under RLS and would otherwise pick a taken slug).
create or replace function unique_org_slug(name text, self uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  base text := org_slug_base(name);
  candidate text := base;
  n int := 1;
begin
  while exists (select 1 from organizations o where o.slug = candidate and o.id is distinct from self) loop
    n := n + 1;
    candidate := base || '-' || n;
  end loop;
  return candidate;
end;
$$;

-- Backfill (oldest first keeps the plain slug).
do $$
declare
  r record;
begin
  for r in select id, name from organizations where slug is null order by created_at loop
    update organizations set slug = unique_org_slug(r.name, r.id) where id = r.id;
  end loop;
end $$;

create unique index if not exists organizations_slug_uidx on organizations (slug);
revoke execute on function unique_org_slug(text, uuid) from public, anon;

create or replace function set_org_slug()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.slug is null or (is_end_user_caller() and not is_admin()) then
      new.slug := unique_org_slug(new.name, new.id);
    end if;
  elsif is_end_user_caller() and not is_admin() then
    new.slug := old.slug;                 -- org members can't take another org's handle
  elsif new.slug is null then
    new.slug := unique_org_slug(new.name, new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_set_slug on organizations;
create trigger organizations_set_slug
  before insert or update on organizations
  for each row execute function set_org_slug();

-- ===========================================================================
-- Keep the courses' host_* copies in sync with the organization
-- ===========================================================================
create or replace function org_brand_of(target_org uuid)
returns table (name text, logo_url text, slug text, website_url text, tagline text)
language sql stable security definer set search_path = public as $$
  select o.name, o.logo_url, o.slug, o.website_url, o.tagline from organizations o where o.id = target_org;
$$;
revoke execute on function org_brand_of(uuid) from public, anon;

-- Replaces 0050's host_name-only sync on course writes.
create or replace function apply_course_host_brand()
returns trigger language plpgsql set search_path = public as $$
declare
  b record;
begin
  if new.org_id is null then
    new.host_name := null; new.host_logo_url := null; new.host_slug := null;
    new.host_website_url := null; new.host_tagline := null;
    return new;
  end if;
  select * into b from org_brand_of(new.org_id);
  new.host_name        := coalesce(b.name, new.host_name);
  new.host_logo_url    := b.logo_url;
  new.host_slug        := b.slug;
  new.host_website_url := b.website_url;
  new.host_tagline     := b.tagline;
  return new;
end;
$$;

-- Named to sort BEFORE courses_protect_org, so the guard sees final values.
drop trigger if exists courses_apply_host_brand on courses;
create trigger courses_apply_host_brand
  before insert or update on courses
  for each row execute function apply_course_host_brand();

-- Org rebranded -> every course follows (SECURITY DEFINER: touches all its courses;
-- host_* only, so 0050's re-review trigger sees no content change).
create or replace function sync_course_host_name()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.name is distinct from old.name
     or new.logo_url is distinct from old.logo_url
     or new.slug is distinct from old.slug
     or new.website_url is distinct from old.website_url
     or new.tagline is distinct from old.tagline then
    update courses
       set host_name = new.name, host_logo_url = new.logo_url, host_slug = new.slug,
           host_website_url = new.website_url, host_tagline = new.tagline
     where org_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_sync_course_host on organizations;
create trigger organizations_sync_course_host
  after update of name, logo_url, slug, website_url, tagline on organizations
  for each row execute function sync_course_host_name();

-- Backfill existing org courses.
update courses c
   set host_name = o.name, host_logo_url = o.logo_url, host_slug = o.slug,
       host_website_url = o.website_url, host_tagline = o.tagline
  from organizations o
 where c.org_id = o.id;

create index if not exists courses_host_slug_idx on courses (host_slug);

-- ===========================================================================
-- Public org profile RPC: expose the brand fields too.
-- ===========================================================================
create or replace function public_organization(uid uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when o.is_published then jsonb_build_object(
    'orgId',        o.id,
    'name',         o.name,
    'about',        o.about,
    'programTypes', o.program_types,
    'agesServed',   o.ages_served,
    'size',         o.size,
    'multiLocation',o.multi_location,
    'logoUrl',      o.logo_url,
    'tagline',      o.tagline,
    'websiteUrl',   o.website_url,
    'slug',         o.slug,
    'locations',    coalesce((
      select jsonb_agg(jsonb_build_object('label', l.label, 'zip', l.zip_code) order by l.is_primary desc)
      from organization_locations l where l.org_id = o.id), '[]'::jsonb)
  ) else null end
  from organizations o
  where o.id = uid;
$$;
grant execute on function public_organization(uuid) to anon, authenticated;

-- ===========================================================================
-- Storage: public `org-branding` bucket. Objects live under "<org_id>/...";
-- only that org's owners/admins (or platform admins) can write there.
-- ===========================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('org-branding', 'org-branding', true, 1048576, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = true, file_size_limit = 1048576, allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp'];

-- Folder name -> org id, safely (non-uuid folders never match).
create or replace function can_write_org_branding(object_name text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  folder text := split_part(object_name, '/', 1);
begin
  if is_admin() then return true; end if;
  if folder !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return false; end if;
  return is_org_admin(folder::uuid);
end;
$$;
revoke execute on function can_write_org_branding(text) from public, anon;
grant execute on function can_write_org_branding(text) to authenticated;

drop policy if exists org_branding_public_read on storage.objects;
create policy org_branding_public_read on storage.objects
  for select using (bucket_id = 'org-branding');
drop policy if exists org_branding_insert on storage.objects;
create policy org_branding_insert on storage.objects
  for insert to authenticated with check (bucket_id = 'org-branding' and can_write_org_branding(name));
drop policy if exists org_branding_update on storage.objects;
create policy org_branding_update on storage.objects
  for update to authenticated using (bucket_id = 'org-branding' and can_write_org_branding(name))
  with check (bucket_id = 'org-branding' and can_write_org_branding(name));
drop policy if exists org_branding_delete on storage.objects;
create policy org_branding_delete on storage.objects
  for delete to authenticated using (bucket_id = 'org-branding' and can_write_org_branding(name));

notify pgrst, 'reload schema';
