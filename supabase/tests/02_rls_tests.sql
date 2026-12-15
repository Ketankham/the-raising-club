-- Security regression checks: each line runs a statement as an `authenticated`
-- API caller (JWT sub = the given user) and asserts it is blocked (ATTACK) or
-- allowed (legit). Run via supabase/tests/run.sh.
\set QUIET on
create or replace function pg_temp.t(label text, uid uuid, stmt text, expect_fail boolean)
returns text language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', uid::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin
    execute stmt;
    execute 'reset role';
    return case when expect_fail then 'FAIL (no error)  ' else 'pass  ' end || label;
  exception when others then
    execute 'reset role';
    return case when expect_fail then 'pass  ' else 'FAIL (' || sqlerrm || ')  ' end || label;
  end;
end $$;
-- Run an admin-only reporting RPC as the seeded admin (user d).
create or replace function pg_temp.as_admin_balances()
returns table (org_id uuid, net_cents bigint, commission_cents bigint, org_share_cents bigint, paid_out_cents bigint, balance_cents bigint)
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000d', true);
  return query select b.org_id, b.net_cents, b.commission_cents, b.org_share_cents, b.paid_out_cents, b.balance_cents from admin_org_balances() b;
end $$;
create or replace function pg_temp.as_admin_revenue()
returns table (course_id uuid, paid_registrations bigint, gross_cents bigint, refunded_cents bigint)
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000d', true);
  return query select r.course_id, r.paid_registrations, r.gross_cents, r.refunded_cents from admin_course_revenue() r;
end $$;
create or replace function pg_temp.v(label text, ok boolean) returns text language sql as
  $$ select case when ok then 'pass  ' else 'FAIL  ' end || label $$;

begin;
-- Attacker = a, owner = b, caregiver(flagged+deactivated) = c, admin = d, staff = e, parent2 = f
\pset tuples_only on
select pg_temp.t('ATTACK profiles role->admin',            '00000000-0000-0000-0000-00000000000a', $q$update profiles set role='admin' where id=auth.uid()$q$, true);
select pg_temp.t('caregiver clears own deactivation/risk (silently ignored)', '00000000-0000-0000-0000-00000000000c', $q$update profiles set deactivated_at=null, risk_flagged=false, plan_status='comp' where id=auth.uid()$q$, false);
select pg_temp.v('  ...deactivated_at/risk/plan unchanged', (select deactivated_at is not null and risk_flagged and plan_status <> 'comp' from profiles where id='00000000-0000-0000-0000-00000000000c'));
select pg_temp.t('legit: update own first_name',           '00000000-0000-0000-0000-00000000000a', $q$update profiles set first_name='Al' where id=auth.uid()$q$, false);
select pg_temp.t('ATTACK join victim org as owner',         '00000000-0000-0000-0000-00000000000a', $q$insert into organization_members(org_id,user_id,member_role) values ('10000000-0000-0000-0000-000000000001', auth.uid(), 'owner')$q$, true);
select pg_temp.t('ATTACK parent creates an organization',   '00000000-0000-0000-0000-00000000000a', $q$insert into organizations(name, owner_user_id) values ('Fake', auth.uid())$q$, true);
select pg_temp.t('ATTACK create course',                    '00000000-0000-0000-0000-00000000000a', $q$insert into courses(slug,title,status,created_by) values ('x','x','published',auth.uid())$q$, true);
select pg_temp.t('ATTACK self-verify',                      '00000000-0000-0000-0000-00000000000c', $q$insert into verifications(user_id,type,status) values (auth.uid(),'background_check','verified')$q$, true);
select pg_temp.t('ATTACK read caregiver DOB',               '00000000-0000-0000-0000-00000000000a', $q$select date_of_birth from caregiver_profiles$q$, true);
select pg_temp.t('ATTACK read authenticate code',           '00000000-0000-0000-0000-00000000000a', $q$select authenticate_user_code from caregiver_profiles$q$, true);
select pg_temp.t('legit: read public caregiver columns',    '00000000-0000-0000-0000-00000000000a', $q$select user_id, is_published from caregiver_profiles$q$, false);
select pg_temp.t('ATTACK deactivated caregiver republishes','00000000-0000-0000-0000-00000000000c', $q$update caregiver_profiles set is_published=false where user_id=auth.uid(); update caregiver_profiles set is_published=true where user_id=auth.uid()$q$, true);
select pg_temp.t('ATTACK self-award trc_course skill',      '00000000-0000-0000-0000-00000000000e', $q$insert into caregiver_profiles(user_id) values (auth.uid()); insert into caregiver_skill_selections(user_id,skill_id,proof) values (auth.uid(),'first_aid','trc_course')$q$, false);
select pg_temp.v('  ...proof was stripped', (select proof is null from caregiver_skill_selections where user_id='00000000-0000-0000-0000-00000000000e' and skill_id='first_aid'));
select pg_temp.t('ATTACK fake self-review',                 '00000000-0000-0000-0000-00000000000e', $q$insert into caregiver_reviews(caregiver_user_id,rating,is_published) values (auth.uid(),5,true)$q$, true);
select pg_temp.t('ATTACK enroll in paid course',            '00000000-0000-0000-0000-00000000000a', $q$insert into course_enrollments(user_id,course_id) values (auth.uid(),'20000000-0000-0000-0000-000000000001')$q$, true);
select pg_temp.t('legit: enroll in free course',            '00000000-0000-0000-0000-00000000000a', $q$insert into course_enrollments(user_id,course_id) values (auth.uid(),'20000000-0000-0000-0000-000000000002')$q$, false);
select pg_temp.t('enrollment status->completed (silently ignored)', '00000000-0000-0000-0000-00000000000a', $q$update course_enrollments set status='completed', last_activity_at=now() where user_id=auth.uid()$q$, false);
select pg_temp.v('  ...status still active', (select status='active' from course_enrollments where user_id='00000000-0000-0000-0000-00000000000a'));
select pg_temp.t('legit: complete module of own course',    '00000000-0000-0000-0000-00000000000a', $q$insert into course_module_progress(enrollment_id,module_id) select id,'22000000-0000-0000-0000-000000000001' from course_enrollments where user_id=auth.uid()$q$, false);
select pg_temp.t('ATTACK progress on other course module',  '00000000-0000-0000-0000-00000000000a', $q$insert into course_module_progress(enrollment_id,module_id) select id,'22000000-0000-0000-0000-000000000002' from course_enrollments where user_id=auth.uid()$q$, true);
select pg_temp.t('ATTACK confirmed reg on paid event (forced pending)', '00000000-0000-0000-0000-00000000000a', $q$insert into event_registrations(event_id,registrant_user_id,status) values ('30000000-0000-0000-0000-000000000001',auth.uid(),'confirmed')$q$, false);
select pg_temp.v('  ...stored as pending', (select status='pending' from event_registrations where registrant_user_id='00000000-0000-0000-0000-00000000000a' and event_id='30000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK flip pending->confirmed',          '00000000-0000-0000-0000-00000000000a', $q$update event_registrations set status='confirmed' where registrant_user_id=auth.uid()$q$, true);
select pg_temp.t('legit: free event registration',          '00000000-0000-0000-0000-00000000000a', $q$insert into event_registrations(event_id,registrant_user_id,status) values ('30000000-0000-0000-0000-000000000002',auth.uid(),'confirmed')$q$, false);
select pg_temp.t('legit: + 1 child (fills capacity=1)',     '00000000-0000-0000-0000-00000000000a', $q$insert into event_registration_children(registration_id) select id from event_registrations where registrant_user_id=auth.uid() and event_id='30000000-0000-0000-0000-000000000002'$q$, false);
select pg_temp.t('legit: other parent registers',           '00000000-0000-0000-0000-00000000000f', $q$insert into event_registrations(event_id,registrant_user_id,status) values ('30000000-0000-0000-0000-000000000002',auth.uid(),'confirmed')$q$, false);
select pg_temp.t('capacity: their child is over capacity',  '00000000-0000-0000-0000-00000000000f', $q$insert into event_registration_children(registration_id) select id from event_registrations where registrant_user_id=auth.uid() and event_id='30000000-0000-0000-0000-000000000002'$q$, true);
select pg_temp.t('legit: self check-in outside window blocked', '00000000-0000-0000-0000-00000000000a', $q$update event_registrations set checked_in_at=now() where registrant_user_id=auth.uid() and event_id='30000000-0000-0000-0000-000000000002'$q$, true);
select pg_temp.t('legit: registrant cancels',               '00000000-0000-0000-0000-00000000000a', $q$update event_registrations set status='cancelled', cancelled_at=now() where registrant_user_id=auth.uid() and event_id='30000000-0000-0000-0000-000000000002'$q$, false);
select pg_temp.t('ATTACK register someone else''s child',  '00000000-0000-0000-0000-00000000000a', $q$insert into event_registration_children(registration_id, child_id) select id,'70000000-0000-0000-0000-000000000001' from event_registrations where registrant_user_id=auth.uid() and event_id='30000000-0000-0000-0000-000000000001'$q$, true);
select pg_temp.t('ATTACK join victim household',            '00000000-0000-0000-0000-00000000000a', $q$insert into household_members(household_id,user_id,member_role,status) values ('40000000-0000-0000-0000-000000000001',auth.uid(),'owner','active')$q$, true);
select pg_temp.t('ATTACK household_for_user(victim)',       '00000000-0000-0000-0000-00000000000a', $q$select household_for_user('00000000-0000-0000-0000-00000000000f')$q$, true);
select pg_temp.t('ATTACK forge notification',               '00000000-0000-0000-0000-00000000000a', $q$select create_notification('00000000-0000-0000-0000-00000000000f','general.welcome','{}'::jsonb,'https://evil')$q$, true);
select pg_temp.t('ATTACK recompute_entitlement',            '00000000-0000-0000-0000-00000000000a', $q$select recompute_entitlement('user','00000000-0000-0000-0000-00000000000f')$q$, true);
select pg_temp.t('ATTACK join a conversation',              '00000000-0000-0000-0000-00000000000a', $q$insert into conversation_participants(conversation_id,user_id) values ('50000000-0000-0000-0000-000000000001',auth.uid())$q$, true);
select pg_temp.t('ATTACK event under victim org',           '00000000-0000-0000-0000-00000000000a', $q$insert into events(slug,title,status,org_id,created_by) values ('f','f','published','10000000-0000-0000-0000-000000000001',auth.uid())$q$, true);
select pg_temp.t('ATTACK accept staff invite (wrong email)','00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if accept_staff_invitation('60000000-0000-0000-0000-000000000001') is not null then raise exception 'joined'; end if; end $d$$q$, false);
select pg_temp.t('legit: invited staff accepts',            '00000000-0000-0000-0000-00000000000e', $q$do $d$ begin if accept_staff_invitation('60000000-0000-0000-0000-000000000001') is null then raise exception 'not joined'; end if; end $d$$q$, false);
select pg_temp.t('ATTACK staff promotes self to owner',     '00000000-0000-0000-0000-00000000000e', $q$update organization_members set member_role='owner' where user_id=auth.uid()$q$, false);
select pg_temp.v('  ...still staff', (select member_role='staff' from organization_members where user_id='00000000-0000-0000-0000-00000000000e'));
select pg_temp.t('legit: org owner creates org event',      '00000000-0000-0000-0000-00000000000b', $q$insert into events(slug,title,status,org_id,created_by,is_featured,host_name) values ('o','o','published','10000000-0000-0000-0000-000000000001',auth.uid(),true,'TRC Official')$q$, false);
select pg_temp.v('  ...not self-featured, host = org name', (select not is_featured and host_name='Victim Org' from events where slug='o'));
select pg_temp.t('legit: admin creates course',             '00000000-0000-0000-0000-00000000000d', $q$insert into courses(slug,title,created_by) values ('adm','adm',auth.uid())$q$, false);
select pg_temp.t('legit: admin updates any profile role',   '00000000-0000-0000-0000-00000000000d', $q$update profiles set role='organization' where id='00000000-0000-0000-0000-00000000000f'$q$, false);
-- Onboarding org owner path (new org user creates org + owner membership)
select pg_temp.t('legit: org signup creates org (RETURNING)','00000000-0000-0000-0000-00000000000f', $q$insert into organizations(id,name,owner_user_id) values ('10000000-0000-0000-0000-000000000099','New Org',auth.uid()) returning id$q$, false);
select pg_temp.t('legit: ...then owner membership',         '00000000-0000-0000-0000-00000000000f', $q$insert into organization_members(org_id,user_id,member_role,status) values ('10000000-0000-0000-0000-000000000099',auth.uid(),'owner','active')$q$, false);
select pg_temp.t('ATTACK read paid module body directly',   '00000000-0000-0000-0000-00000000000a', $q$select body from course_modules$q$, true);
select pg_temp.t('ATTACK read event join_url directly',     '00000000-0000-0000-0000-00000000000a', $q$select join_url from event_locations$q$, true);
select pg_temp.t('legit: outline (titles) still readable',  '00000000-0000-0000-0000-00000000000a', $q$select id, title, est_minutes from course_modules$q$, false);
select pg_temp.t('ATTACK course_content(paid) w/o purchase','00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if course_content('20000000-0000-0000-0000-000000000001') is not null then raise exception 'leaked'; end if; end $d$$q$, false);
select pg_temp.t('legit: course_content(free) unlocked',    '00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if course_content('20000000-0000-0000-0000-000000000002') is null then raise exception 'locked'; end if; end $d$$q$, false);
select pg_temp.t('legit: admin gets paid content',          '00000000-0000-0000-0000-00000000000d', $q$do $d$ begin if course_content('20000000-0000-0000-0000-000000000001') is null then raise exception 'locked'; end if; end $d$$q$, false);
insert into course_enrollments (user_id, course_id, status) values ('00000000-0000-0000-0000-00000000000f','20000000-0000-0000-0000-000000000001','active');
select pg_temp.t('legit: buyer gets paid content',          '00000000-0000-0000-0000-00000000000f', $q$do $d$ begin if course_content('20000000-0000-0000-0000-000000000001') is null then raise exception 'locked'; end if; end $d$$q$, false);
-- ---------------------------------------------------------------------------
-- Org-authored courses (0050). b = owner of Victim Org (…01); e = staff of it
-- (joined via the staff invite above); f owns Other Org (…02, not enabled).
-- ---------------------------------------------------------------------------
select pg_temp.t('ATTACK org not enabled creates course',  '00000000-0000-0000-0000-00000000000b', $q$insert into courses(slug,title,org_id,created_by) values ('o1','o1','10000000-0000-0000-0000-000000000001',auth.uid())$q$, true);
select pg_temp.t('ATTACK org enables itself (ignored)',     '00000000-0000-0000-0000-00000000000b', $q$update organizations set can_author_courses=true where id='10000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...still not enabled', (select not can_author_courses from organizations where id='10000000-0000-0000-0000-000000000001'));
select pg_temp.t('legit: platform admin enables org',       '00000000-0000-0000-0000-00000000000d', $q$update organizations set can_author_courses=true, course_author_enabled_at=now() where id='10000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.t('ATTACK create course before accepting agreement', '00000000-0000-0000-0000-00000000000b', $q$insert into courses(slug,title,org_id,created_by) values ('pre','pre','10000000-0000-0000-0000-000000000001',auth.uid())$q$, true);
select pg_temp.t('ATTACK forge an agreement acceptance',     '00000000-0000-0000-0000-00000000000b', $q$insert into org_agreement_acceptances(org_id,version,body_sha256,commission_pct,accepted_by) select '10000000-0000-0000-0000-000000000001', version, body_sha256, 20, auth.uid() from partner_agreement_versions where is_current$q$, true);
-- The accept server action writes evidence with the service role:
insert into org_agreement_acceptances (org_id, version, body_sha256, commission_pct, accepted_by, ip_address)
  select '10000000-0000-0000-0000-000000000001', version, body_sha256, 20, '00000000-0000-0000-0000-00000000000b', '203.0.113.7'
  from partner_agreement_versions where is_current;
select pg_temp.v('  ...agreement current after owner accepts', (select org_has_current_agreement('10000000-0000-0000-0000-000000000001')));
select pg_temp.t('legit: org owner creates course (featured+published requested)', '00000000-0000-0000-0000-00000000000b', $q$insert into courses(id,slug,title,org_id,created_by,status,is_featured) values ('29000000-0000-0000-0000-000000000001','org-c','Org Course','10000000-0000-0000-0000-000000000001',auth.uid(),'published',true) returning id$q$, false);
select pg_temp.v('  ...forced to draft, not featured, host = org', (select status='draft' and is_free and not is_featured and host_name='Victim Org' from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK create course for another org',    '00000000-0000-0000-0000-00000000000b', $q$insert into courses(slug,title,org_id,created_by) values ('o2','o2','10000000-0000-0000-0000-000000000002',auth.uid())$q$, true);
select pg_temp.t('ATTACK non-enabled org owner',            '00000000-0000-0000-0000-00000000000f', $q$insert into courses(slug,title,org_id,created_by) values ('o3','o3','10000000-0000-0000-0000-000000000002',auth.uid())$q$, true);
select pg_temp.t('legit: author adds a chapter + module',   '00000000-0000-0000-0000-00000000000b', $q$insert into course_chapters(id,course_id,title) values ('29100000-0000-0000-0000-000000000001','29000000-0000-0000-0000-000000000001','Ch'); insert into course_modules(id,course_id,chapter_id,title,body) values ('29200000-0000-0000-0000-000000000001','29000000-0000-0000-0000-000000000001','29100000-0000-0000-0000-000000000001','M','<p>x</p>')$q$, false);
-- The course editor's save (admin-actions.ts syncRows). Upsert can't work on the
-- column-restricted content tables; insert-new + update-by-id must.
select pg_temp.t('known: upsert on course_modules is refused', '00000000-0000-0000-0000-00000000000b', $q$insert into course_modules(id,course_id,chapter_id,title,body) values ('29200000-0000-0000-0000-000000000001','29000000-0000-0000-0000-000000000001','29100000-0000-0000-0000-000000000001','M','<p>y</p>') on conflict (id) do update set body = excluded.body$q$, true);
select pg_temp.t('legit: editor save (read ids, insert new, update existing)', '00000000-0000-0000-0000-00000000000b', $q$do $d$ begin
  if not exists (select 1 from course_modules where course_id='29000000-0000-0000-0000-000000000001' and id='29200000-0000-0000-0000-000000000001') then raise exception 'own id not readable'; end if;
  insert into course_modules(id,course_id,chapter_id,title,body,video_url,position) values ('29200000-0000-0000-0000-000000000002','29000000-0000-0000-0000-000000000001','29100000-0000-0000-0000-000000000001','M2','<p>b</p>','https://v.test/2',1);
  update course_modules set title='M', body='<p>x2</p>', video_url='https://v.test/1', position=0 where id='29200000-0000-0000-0000-000000000001';
  if not found then raise exception 'update hit 0 rows'; end if;
  insert into course_module_resources(id,course_id,module_id,label,kind,url,position) values ('29300000-0000-0000-0000-000000000001','29000000-0000-0000-0000-000000000001','29200000-0000-0000-0000-000000000001','R','link','https://r.test',0);
  update course_module_resources set url='https://r.test/2' where id='29300000-0000-0000-0000-000000000001';
  delete from course_modules where course_id='29000000-0000-0000-0000-000000000001' and id not in ('29200000-0000-0000-0000-000000000001');
end $d$$q$, false);
select pg_temp.v('  ...body saved, extra module pruned', (select count(*)=1 and bool_and(body='<p>x2</p>') from course_modules where course_id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK author self-publishes (ignored)',  '00000000-0000-0000-0000-00000000000b', $q$update courses set status='published', is_featured=true, review_status='approved' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...still draft, not approved/featured', (select status='draft' and review_status='none' and not is_featured from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK org staff edits the course (0 rows)', '00000000-0000-0000-0000-00000000000e', $q$update courses set title='hacked' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...title unchanged', (select title='Org Course' from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('legit: author submits for review',        '00000000-0000-0000-0000-00000000000b', $q$update courses set review_status='pending' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...pending with submitted_at/by', (select review_status='pending' and submitted_at is not null and submitted_by='00000000-0000-0000-0000-00000000000b' from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK attacker sees unpublished org course', '00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if exists (select 1 from courses where id='29000000-0000-0000-0000-000000000001') then raise exception 'visible'; end if; end $d$$q$, false);
select pg_temp.t('legit: admin approves (publishes)',       '00000000-0000-0000-0000-00000000000d', $q$update courses set status='published', review_status='approved', reviewed_at=now(), reviewed_by=auth.uid(), published_at=now(), audience='org_members' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.t('ATTACK outsider sees members-only course','00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if exists (select 1 from courses where id='29000000-0000-0000-0000-000000000001') or exists (select 1 from course_modules where course_id='29000000-0000-0000-0000-000000000001') then raise exception 'visible'; end if; end $d$$q$, false);
select pg_temp.t('ATTACK outsider enrolls in members-only', '00000000-0000-0000-0000-00000000000a', $q$insert into course_enrollments(user_id,course_id) values (auth.uid(),'29000000-0000-0000-0000-000000000001')$q$, true);
select pg_temp.t('ATTACK outsider reads members-only content','00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if course_content('29000000-0000-0000-0000-000000000001') is not null then raise exception 'leaked'; end if; end $d$$q$, false);
select pg_temp.t('legit: org staff sees + enrolls',         '00000000-0000-0000-0000-00000000000e', $q$do $d$ begin if not exists (select 1 from courses where id='29000000-0000-0000-0000-000000000001') then raise exception 'hidden'; end if; end $d$; insert into course_enrollments(user_id,course_id) values (auth.uid(),'29000000-0000-0000-0000-000000000001')$q$, false);
select pg_temp.t('legit: author edits live course title',   '00000000-0000-0000-0000-00000000000b', $q$update courses set title='Org Course v2' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...still live, back to pending review', (select status='published' and review_status='pending' from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('legit: admin re-approves',                '00000000-0000-0000-0000-00000000000d', $q$update courses set review_status='approved' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.t('legit: author edits a module of live course', '00000000-0000-0000-0000-00000000000b', $q$update course_modules set title='M2' where id='29200000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...child edit also triggers re-review', (select review_status='pending' from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK author deletes course with learners','00000000-0000-0000-0000-00000000000b', $q$delete from courses where id='29000000-0000-0000-0000-000000000001'$q$, true);
-- ---------------------------------------------------------------------------
-- Org branding (0051)
-- ---------------------------------------------------------------------------
select pg_temp.v('slugs backfilled + unique', (select count(distinct slug) = count(*) and bool_and(slug is not null) from organizations));
select pg_temp.t('legit: org owner sets logo/tagline/website', '00000000-0000-0000-0000-00000000000b', $q$update organizations set logo_url='https://xocomzqhlciukgodjptr.supabase.co/storage/v1/object/public/org-branding/10000000-0000-0000-0000-000000000001/logo.png', tagline='Play-based learning since 2009', website_url='https://victim.example' where id='10000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...org courses carry the brand', (select bool_and(host_logo_url like '%/org-branding/%' and host_tagline='Play-based learning since 2009' and host_website_url='https://victim.example' and host_slug=(select slug from organizations where id='10000000-0000-0000-0000-000000000001')) from courses where org_id='10000000-0000-0000-0000-000000000001'));
select pg_temp.v('  ...rebrand did not trigger a re-review', (select review_status='pending' from courses where id='29000000-0000-0000-0000-000000000001'));
select pg_temp.t('ATTACK hot-linked / tracking logo URL',   '00000000-0000-0000-0000-00000000000b', $q$update organizations set logo_url='https://evil.example/pixel.png' where id='10000000-0000-0000-0000-000000000001'$q$, true);
select pg_temp.t('ATTACK javascript: website URL',          '00000000-0000-0000-0000-00000000000b', $q$update organizations set website_url='javascript:alert(1)' where id='10000000-0000-0000-0000-000000000001'$q$, true);
select pg_temp.t('ATTACK org takes another slug (ignored)', '00000000-0000-0000-0000-00000000000b', $q$update organizations set slug='other-org' where id='10000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...slug unchanged', (select slug='victim-org' from organizations where id='10000000-0000-0000-0000-000000000001'));
select pg_temp.t('legit: same-name org gets a unique slug under RLS', '00000000-0000-0000-0000-00000000000b', $q$insert into organizations(id,name,owner_user_id) values ('10000000-0000-0000-0000-000000000003','Victim Org',auth.uid())$q$, false);
select pg_temp.v('  ...slug victim-org-2', (select slug='victim-org-2' from organizations where id='10000000-0000-0000-0000-000000000003'));
select pg_temp.t('legit: org admin uploads to own folder',  '00000000-0000-0000-0000-00000000000b', $q$insert into storage.objects(bucket_id,name) values ('org-branding','10000000-0000-0000-0000-000000000001/logo.png')$q$, false);
select pg_temp.t('ATTACK upload into another org folder',   '00000000-0000-0000-0000-00000000000a', $q$insert into storage.objects(bucket_id,name) values ('org-branding','10000000-0000-0000-0000-000000000001/x.png')$q$, true);
select pg_temp.t('ATTACK upload to non-uuid folder',        '00000000-0000-0000-0000-00000000000b', $q$insert into storage.objects(bucket_id,name) values ('org-branding','public/x.png')$q$, true);
select pg_temp.t('ATTACK staff (non-admin) replaces logo',  '00000000-0000-0000-0000-00000000000e', $q$update storage.objects set name='10000000-0000-0000-0000-000000000001/logo2.png' where bucket_id='org-branding'$q$, false);
select pg_temp.v('  ...logo object untouched', (select count(*)=1 from storage.objects where bucket_id='org-branding' and name='10000000-0000-0000-0000-000000000001/logo.png'));
-- ---------------------------------------------------------------------------
-- Org course pricing, sales ledger, payouts (0052)
-- ---------------------------------------------------------------------------
select pg_temp.t('legit: author creates priced draft ($49)', '00000000-0000-0000-0000-00000000000b', $q$insert into courses(id,slug,title,org_id,created_by,is_free,price_cents) values ('29000000-0000-0000-0000-000000000002','paid-org','Paid Org Course','10000000-0000-0000-0000-000000000001',auth.uid(),false,4900)$q$, false);
select pg_temp.v('  ...price kept on the draft', (select not is_free and price_cents=4900 and currency='usd' from courses where id='29000000-0000-0000-0000-000000000002'));
select pg_temp.t('ATTACK price below $5',                   '00000000-0000-0000-0000-00000000000b', $q$update courses set price_cents=100 where id='29000000-0000-0000-0000-000000000002'$q$, true);
select pg_temp.t('ATTACK paid members-only course',         '00000000-0000-0000-0000-00000000000b', $q$update courses set audience='org_members' where id='29000000-0000-0000-0000-000000000002'$q$, true);
select pg_temp.t('ATTACK org sets its own commission (ignored)', '00000000-0000-0000-0000-00000000000b', $q$update organizations set course_commission_pct=0 where id='10000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('  ...commission still 20%', (select course_commission_pct=20 from organizations where id='10000000-0000-0000-0000-000000000001'));
select pg_temp.t('legit: admin approves the priced course', '00000000-0000-0000-0000-00000000000d', $q$update courses set status='published', review_status='approved', published_at=now() where id='29000000-0000-0000-0000-000000000002'$q$, false);
select pg_temp.t('legit: author raises price on live course','00000000-0000-0000-0000-00000000000b', $q$update courses set price_cents=9900 where id='29000000-0000-0000-0000-000000000002'$q$, false);
select pg_temp.v('  ...live price unchanged, $99 proposed, back in review', (select price_cents=4900 and proposed_price_cents=9900 and review_status='pending' and status='published' from courses where id='29000000-0000-0000-0000-000000000002'));
-- A purchase (service-role style write) lands in the ledger with the 20% snapshot.
insert into course_enrollments (user_id, course_id, status, amount_cents, currency, stripe_payment_intent_id, paid_at)
  values ('00000000-0000-0000-0000-00000000000f','29000000-0000-0000-0000-000000000002','active',4900,'usd','pi_test_1',now());
update organizations set course_commission_pct = 30 where id='10000000-0000-0000-0000-000000000001';
select pg_temp.v('commission change voids the acceptance', (select not org_has_current_agreement('10000000-0000-0000-0000-000000000001')));
select pg_temp.t('ATTACK re-price before re-accepting',     '00000000-0000-0000-0000-00000000000b', $q$update courses set status='draft' where id='29000000-0000-0000-0000-000000000002'; update courses set price_cents=5900 where id='29000000-0000-0000-0000-000000000002'$q$, true);
select pg_temp.t('legit: free edits still allowed meanwhile','00000000-0000-0000-0000-00000000000b', $q$update courses set subtitle='New subtitle' where id='29000000-0000-0000-0000-000000000001'$q$, false);
select pg_temp.v('ledger: sale recorded with org + 20% snapshot', (select org_id='10000000-0000-0000-0000-000000000001' and commission_pct=20 and amount_cents=4900 from course_sales where stripe_payment_intent_id='pi_test_1'));
select pg_temp.v('admin balance: $49 net, $9.80 fee, $39.20 owed', (select net_cents=4900 and commission_cents=980 and org_share_cents=3920 and balance_cents=3920 from pg_temp.as_admin_balances() where org_id='10000000-0000-0000-0000-000000000001'));
select pg_temp.t('legit: admin records a $39.20 payout',    '00000000-0000-0000-0000-00000000000d', $q$insert into org_payouts(org_id,amount_cents,reference) values ('10000000-0000-0000-0000-000000000001',3920,'ACH-1')$q$, false);
update course_enrollments set status='cancelled', refunded_amount_cents=4900, cancelled_at=now() where stripe_payment_intent_id='pi_test_1';
select pg_temp.v('refund after payout: balance goes to -$39.20', (select net_cents=0 and paid_out_cents=3920 and balance_cents=-3920 from pg_temp.as_admin_balances() where org_id='10000000-0000-0000-0000-000000000001'));
select pg_temp.v('per-course revenue: 1 paid registration, $49 gross, $49 refunded', (select paid_registrations=1 and gross_cents=4900 and refunded_cents=4900 from pg_temp.as_admin_revenue() where course_id='29000000-0000-0000-0000-000000000002'));
select pg_temp.t('ATTACK non-admin reads revenue report',   '00000000-0000-0000-0000-00000000000b', $q$select * from admin_course_revenue()$q$, true);
select pg_temp.t('legit: org admins read their acceptance record', '00000000-0000-0000-0000-00000000000b', $q$do $d$ begin if not exists (select 1 from org_agreement_acceptances where ip_address='203.0.113.7') then raise exception 'missing'; end if; end $d$$q$, false);
select pg_temp.t('ATTACK outsider reads acceptance records', '00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if exists (select 1 from org_agreement_acceptances) then raise exception 'visible'; end if; end $d$$q$, false);
select pg_temp.t('ATTACK non-admin reads sales ledger',     '00000000-0000-0000-0000-00000000000b', $q$do $d$ begin if exists (select 1 from course_sales) then raise exception 'visible'; end if; end $d$$q$, false);
select pg_temp.t('ATTACK org records its own payout',       '00000000-0000-0000-0000-00000000000b', $q$insert into org_payouts(org_id,amount_cents) values ('10000000-0000-0000-0000-000000000001',100000)$q$, true);
select pg_temp.t('legit: org owner sees own earnings',      '00000000-0000-0000-0000-00000000000b', $q$do $d$ begin if org_course_earnings('10000000-0000-0000-0000-000000000001') is null then raise exception 'none'; end if; end $d$$q$, false);
select pg_temp.t('ATTACK outsider reads org earnings',      '00000000-0000-0000-0000-00000000000a', $q$select org_course_earnings('10000000-0000-0000-0000-000000000001')$q$, true);
-- Trusted definer paths must still work through the guards.
insert into course_quizzes (id, course_id, pass_threshold) values ('23000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000002',60);
insert into course_quiz_questions (id, course_id, quiz_id, prompt) values ('24000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000002','23000000-0000-0000-0000-000000000001','Q');
insert into course_quiz_options (id, course_id, question_id, body, is_correct) values ('25000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000002','24000000-0000-0000-0000-000000000001','A',true);
select pg_temp.t('legit: learner passes quiz (definer RPC)', '00000000-0000-0000-0000-00000000000a', $q$select submit_course_quiz('20000000-0000-0000-0000-000000000002', '{"24000000-0000-0000-0000-000000000001":"25000000-0000-0000-0000-000000000001"}'::jsonb)$q$, false);
select pg_temp.v('  ...enrollment completed + certificate issued', (select e.status='completed' and exists (select 1 from certificates c where c.user_id=e.user_id) from course_enrollments e where e.user_id='00000000-0000-0000-0000-00000000000a' and e.course_id='20000000-0000-0000-0000-000000000002'));
insert into plans (id, key, audience, name, adult_seats) values ('80000000-0000-0000-0000-000000000001','fam3','families','Family 3',3);
insert into user_plans (subject_type, subject_id, plan_id, source, status) values ('household','40000000-0000-0000-0000-000000000001','80000000-0000-0000-0000-000000000001','manual','active');
insert into household_invitations (household_id, email, token) values ('40000000-0000-0000-0000-000000000001','staff@x.test','61000000-0000-0000-0000-000000000001');
select pg_temp.t('ATTACK accept household invite (wrong email)', '00000000-0000-0000-0000-00000000000a', $q$do $d$ begin if accept_household_invitation('61000000-0000-0000-0000-000000000001') is not null then raise exception 'joined'; end if; end $d$$q$, false);
select pg_temp.t('legit: invitee accepts household invite',  '00000000-0000-0000-0000-00000000000e', $q$do $d$ begin if accept_household_invitation('61000000-0000-0000-0000-000000000001') is null then raise exception 'not joined'; end if; end $d$$q$, false);
-- Sign-up-from-invite: an anonymous guest attaches the invited email, which
-- stays in auth.users.email_change (unconfirmed) while they accept.
insert into auth.users (id, email, email_change, is_anonymous) values ('00000000-0000-0000-0000-000000000010', null, 'pending@x.test', true);
insert into household_invitations (household_id, email, token) values ('40000000-0000-0000-0000-000000000001','pending@x.test','61000000-0000-0000-0000-000000000002');
select pg_temp.t('legit: pending-email invitee accepts invite', '00000000-0000-0000-0000-000000000010', $q$do $d$ begin if accept_household_invitation('61000000-0000-0000-0000-000000000002') is null then raise exception 'not joined'; end if; end $d$$q$, false);
rollback;
