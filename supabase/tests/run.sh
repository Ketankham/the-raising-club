#!/usr/bin/env bash
# Security regression suite for RLS / triggers / RPC grants.
#
# Builds a THROWAWAY database on a LOCAL Postgres (never point this at the
# Supabase project), stubs the bits of Supabase the migrations need (roles,
# auth.uid()/auth.jwt(), auth.users, storage), applies every migration in
# order, seeds a few users, then runs each check as the `authenticated` role
# with a JWT subject — the same way PostgREST executes app requests.
#
# Usage:  PGHOST=localhost PGPORT=5432 PGUSER=postgres supabase/tests/run.sh
# Exit code is non-zero if any check fails.
set -euo pipefail
cd "$(dirname "$0")/../.."
DB="${TEST_DB:-trc_rls_test}"
P="psql -v ON_ERROR_STOP=1 -q"

$P -d postgres -c "drop database if exists $DB" -c "create database $DB" >/dev/null
$P -d "$DB" -f supabase/tests/00_supabase_stubs.sql >/dev/null
for f in $(ls supabase/migrations/*.sql | sort); do
  $P -d "$DB" -f "$f" >/dev/null 2>/tmp/trc_mig_err.txt || { echo "MIGRATION FAILED: $f"; cat /tmp/trc_mig_err.txt; exit 1; }
done
echo "✓ all migrations applied"
# Idempotency: re-run 0041 AND everything after it, in order (re-running one
# alone would roll later redefinitions back). 0041+ ships as one paste-in
# script for databases that stopped anywhere between 0040 and 0047.
for f in $(ls supabase/migrations/*.sql | sort); do
  [[ "$(basename "$f")" < "0041" ]] && continue
  $P -d "$DB" -f "$f" >/dev/null 2>&1 || { echo "RE-RUN FAILED (not idempotent): $f"; exit 1; }
done
echo "✓ 0041+ re-run cleanly (idempotent)"
$P -d "$DB" -f supabase/tests/01_seed.sql >/dev/null

out=$(psql -d "$DB" -f supabase/tests/02_rls_tests.sql 2>&1 | sed '/^\s*$/d')
echo "$out"
pass=$(echo "$out" | grep -c '^ *pass' || true)
fail=$(echo "$out" | grep -vc '^ *pass' || true)
echo "----"
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
