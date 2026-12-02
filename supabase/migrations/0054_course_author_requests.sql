-- 0054_course_author_requests.sql
-- Organizations can ask TRC to enable course creation (Courses tab → "Request
-- access"). The request timestamp is written by the server (service role) and
-- admins are notified with a link to the org owner's admin page, where the
-- "Can create courses" toggle lives. Idempotent. Run order: 0053 -> 0054.

alter table organizations
  add column if not exists course_author_requested_at timestamptz;

insert into notification_types
  (key, category, name, description, inapp_enabled, email_enabled,
   inapp_title, inapp_body, email_subject, email_body, available_vars, sort_order)
values
  ('course.author_requested', 'courses', 'Course creation requested',
   'Sent to admins when an organization asks to create courses.', true, false,
   'Course creation requested',
   '{{org_name}} would like to create courses. Open their account to turn on course creation.',
   '', '', '[{"token":"org_name","label":"Organization name"}]'::jsonb, 89)
on conflict (key) do nothing;

notify pgrst, 'reload schema';
