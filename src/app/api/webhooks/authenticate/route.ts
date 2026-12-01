import "server-only";
import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { handleAuthenticateWebhook } from "@/lib/authenticate/webhook-handlers";
import type { AuthWebhookPayload } from "@/lib/authenticate/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/webhooks/authenticate
 * Receives event notifications from Authenticate (authenticate.com).
 * Intentionally outside [locale] so the URL is always /api/webhooks/authenticate
 * regardless of locale — external services need a stable, prefix-free URL.
 */
/** Constant-time string comparison (no early exit on the first differing byte). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Still do a comparison of equal length so timing doesn't reveal the length check path.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export async function POST(request: Request) {
  // Auth: ALWAYS required, in every environment (fail closed). Accepts
  // AUTHENTICATE_WEBHOOK_SECRET or AUTHENTICATE_API_KEY (Authenticate sends the
  // API key as the Bearer credential on webhook calls). A forged call could
  // otherwise mark caregivers verified or trigger auto-deactivation.
  const validSecrets = [process.env.AUTHENTICATE_WEBHOOK_SECRET, process.env.AUTHENTICATE_API_KEY].filter(
    (v): v is string => !!v,
  );
  if (validSecrets.length === 0) {
    console.error("[authenticate webhook] no secret configured — rejecting");
    return Response.json({ error: "Not configured" }, { status: 503 });
  }

  const authHeader = request.headers.get("authorization");
  const sig =
    request.headers.get("x-authenticate-signature") ??
    request.headers.get("x-webhook-secret") ??
    (authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : null);
  if (!sig || !validSecrets.some((secret) => safeEqual(sig, secret))) {
    console.warn("[authenticate webhook] rejected: missing or invalid credential");
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: AuthWebhookPayload;
  try {
    payload = (await request.json()) as AuthWebhookPayload;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  console.log("[authenticate webhook] received event:", payload.event, "userCode:", payload.userCode?.slice(0, 8));

  if (!payload.event || !payload.userCode) {
    return Response.json({ error: "Missing event or userCode" }, { status: 400 });
  }

  // Acknowledge immediately; use after() so Vercel keeps the function alive
  // until the handler finishes writing to the DB (fire-and-forget gets killed).
  after(
    handleAuthenticateWebhook(payload).catch((err) =>
      console.error("[authenticate webhook] handler threw:", err)
    )
  );

  return Response.json({ ok: true });
}
