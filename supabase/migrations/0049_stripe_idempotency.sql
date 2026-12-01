-- 0049_stripe_idempotency.sql
-- Webhook hardening:
--   * stripe_webhook_events: dedupe Stripe event ids. A row is inserted when an
--     event is first received and stamped processed_at once handled, so
--     redeliveries of an already-processed event are skipped, while a failed
--     attempt (processed_at null) is safely re-processed on Stripe's retry.
--   * course_enrollments.seat_source_enrollment_id: org "team seat" grants made
--     from a paid purchase point at the purchasing enrollment, so refunding the
--     purchase can revoke the seats it granted.
-- Service-role only (RLS on, no user policies). Idempotent.
-- Run order: 0048 -> 0049.

create table if not exists stripe_webhook_events (
  id           text primary key,          -- Stripe event id (evt_...)
  type         text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);
alter table stripe_webhook_events enable row level security;

alter table course_enrollments
  add column if not exists seat_source_enrollment_id uuid
    references course_enrollments (id) on delete set null;
create index if not exists course_enrollments_seat_source_idx
  on course_enrollments (seat_source_enrollment_id)
  where seat_source_enrollment_id is not null;
