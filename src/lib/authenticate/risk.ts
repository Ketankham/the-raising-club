import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { createAuthenticateUser, runRiskScore } from "./client";

/*
 * Risk-score helpers. Deliberately NOT in a "use server" file: anything exported
 * from one becomes a public POST endpoint, and these write with the service-role
 * client for a caller-supplied userId. Only call them from trusted server code
 * with the *authenticated* user's own id.
 */

/** Fetch the Authenticate risk score and persist it on the profile row.
 *  Service-role write: risk_* columns are not user-writable (see 0048). */
export async function storeRiskScore(userId: string, userCode: string): Promise<void> {
  const admin = createAdminClient();
  if (!admin) return;
  const score = await runRiskScore(userCode);
  if (score === null) return;
  const flagged = score >= 67;
  await admin
    .from("profiles")
    .update({ risk_score: score, risk_flagged: flagged, risk_checked_at: new Date().toISOString() })
    .eq("id", userId);
  if (flagged) {
    console.warn(`[authenticate] High risk score ${score} for user ${userId}`);
  }
}

/** Run the Authenticate risk score check for a non-caregiver user (parent / org).
 *  Creates an Authenticate user, scores them, stores result on profiles.
 *  Called fire-and-forget from onboarding completion with the session user's id. */
export async function runRiskScoreForUser(
  userId: string,
  params: { firstName: string; lastName: string; email: string; dob: string },
): Promise<void> {
  try {
    const admin = createAdminClient();
    if (!admin) return;

    const { data: existing } = await admin
      .from("profiles")
      .select("authenticate_user_code, risk_checked_at")
      .eq("id", userId)
      .single();
    let userCode = (existing?.authenticate_user_code as string | null) ?? null;

    if (!userCode) {
      userCode = await createAuthenticateUser(params);
      await admin.from("profiles").update({ authenticate_user_code: userCode }).eq("id", userId);
    }

    if (!existing?.risk_checked_at) {
      await storeRiskScore(userId, userCode);
    }
  } catch (err) {
    console.error("[authenticate] runRiskScoreForUser error:", err instanceof Error ? err.message : err);
  }
}
