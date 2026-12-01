-- Seed data for supabase/tests/run.sh (throwaway local DB only).
-- Fixed ids for readability.
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'attacker@x.test'),
  ('00000000-0000-0000-0000-00000000000b', 'owner@x.test'),
  ('00000000-0000-0000-0000-00000000000c', 'caregiver@x.test'),
  ('00000000-0000-0000-0000-00000000000d', 'admin@x.test'),
  ('00000000-0000-0000-0000-00000000000e', 'staff@x.test'),
  ('00000000-0000-0000-0000-00000000000f', 'parent2@x.test');
update profiles set role = 'parent', onboarding_completed_at = now() where id in ('00000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-00000000000f');
update profiles set role = 'organization', onboarding_completed_at = now() where id = '00000000-0000-0000-0000-00000000000b';
update profiles set role = 'caregiver', onboarding_completed_at = now(), risk_flagged = true, deactivated_at = now() where id = '00000000-0000-0000-0000-00000000000c';
update profiles set role = 'admin' where id = '00000000-0000-0000-0000-00000000000d';
update profiles set role = 'caregiver', onboarding_completed_at = now() where id = '00000000-0000-0000-0000-00000000000e';
insert into organizations (id, name, owner_user_id) values ('10000000-0000-0000-0000-000000000001', 'Victim Org', '00000000-0000-0000-0000-00000000000b');
insert into organization_members (org_id, user_id, member_role) values ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', 'owner');
insert into caregiver_profiles (user_id, is_published, date_of_birth, authenticate_user_code) values ('00000000-0000-0000-0000-00000000000c', true, '1990-01-01', 'CODE-C');
insert into courses (id, slug, title, status, is_free, price_cents) values
  ('20000000-0000-0000-0000-000000000001', 'paid', 'Paid', 'published', false, 5000),
  ('20000000-0000-0000-0000-000000000002', 'free', 'Free', 'published', true, 0);
insert into course_chapters (id, course_id, title) values ('21000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', 'Ch');
insert into course_modules (id, course_id, chapter_id, title) values
  ('22000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', '21000000-0000-0000-0000-000000000001', 'M1');
insert into course_chapters (id, course_id, title) values ('21000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', 'PaidCh');
insert into course_modules (id, course_id, chapter_id, title) values
  ('22000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', '21000000-0000-0000-0000-000000000002', 'PaidM');
insert into events (id, slug, title, status, price_model, price_cents, child_capacity, org_id, created_by) values
  ('30000000-0000-0000-0000-000000000001', 'paid-ev', 'Paid', 'published', 'paid', 2000, null, '10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b'),
  ('30000000-0000-0000-0000-000000000002', 'free-ev', 'Free', 'published', 'included', 0, 1, '10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b');
insert into event_sessions (event_id, starts_at, ends_at) values
  ('30000000-0000-0000-0000-000000000002', now() + interval '3 days', now() + interval '3 days 2 hours');
insert into households (id, owner_user_id) values ('40000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000f');
insert into household_members (household_id, user_id, member_role, status) values ('40000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000f', 'owner', 'active');
insert into conversations (id, kind, created_by) values ('50000000-0000-0000-0000-000000000001', 'direct', '00000000-0000-0000-0000-00000000000f');
insert into staff_invitations (org_id, email, token) values ('10000000-0000-0000-0000-000000000001', 'staff@x.test', '60000000-0000-0000-0000-000000000001');
insert into children (id, parent_user_id) values ('70000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000f');
-- Second org (not enabled for course authoring), owned by parent2.
insert into organizations (id, name, owner_user_id) values ('10000000-0000-0000-0000-000000000002', 'Other Org', '00000000-0000-0000-0000-00000000000f');
