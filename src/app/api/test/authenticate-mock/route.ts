import "server-only";
import { createClient } from "@/lib/supabase/server";

// Disabled unless ENABLE_AUTHENTICATE_MOCK=true on a NON-production deployment,
// and even then only usable by a signed-in platform admin (it spends the real
// AUTHENTICATE_API_KEY and fires webhooks for any userCode). Otherwise 404.
// It calls Authenticate's mock endpoints to trigger a real webhook without
// needing a physical ID document — useful for testing the full pipeline.
//
// Usage (GET):
//   /api/test/authenticate-mock?userCode=<code>&scenario=passport
//
// Scenarios: passport (default) | criminal | sex_offender | risk

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Hardcoded Authenticate test userAccessCodes (from their docs)
const TEST_CODES = {
  success: "100385a1-4308-49db-889f-9a898fa88c21",
  error1:  "2d91a19f-d07b-48f0-912f-886ed67009dd",
  error2:  "26682cb8-d672-4e0a-a26d-3b9a7cafab64",
};

const BASE = "https://api-v3.authenticating.com";

const notFound = () => new Response("Not found", { status: 404 });

async function isPlatformAdmin(): Promise<boolean> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return false;
    const { data: me } = await supabase
      .from("profiles")
      .select("role, deactivated_at")
      .eq("id", user.id)
      .maybeSingle();
    return me?.role === "admin" && !me?.deactivated_at;
  } catch {
    return false;
  }
}

export async function GET(request: Request) {
  // VERCEL_ENV (not NODE_ENV) distinguishes prod from preview/staging builds,
  // which all run with NODE_ENV=production.
  const enabled =
    process.env.ENABLE_AUTHENTICATE_MOCK === "true" && process.env.VERCEL_ENV !== "production";
  if (!enabled) return notFound();
  if (!(await isPlatformAdmin())) return notFound();

  const apiKey = process.env.AUTHENTICATE_API_KEY;
  if (!apiKey) {
    return Response.json({ error: "Not configured" }, { status: 500 });
  }

  const { searchParams } = new URL(request.url);
  const userCode = searchParams.get("userCode") ?? TEST_CODES.success;
  const scenario = searchParams.get("scenario") ?? "passport";

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  const body = JSON.stringify({ userAccessCode: userCode });

  const endpoints: Record<string, string> = {
    passport:    `${BASE}/mock/identity/passport/scan/data`,
    criminal:    `${BASE}/mock/identity/criminal/seven/year`,
    sex_offender:`${BASE}/mock/identity/criminal/sex-offender`,
    risk:        `${BASE}/mock/identity/risk/score`,
  };

  const url = endpoints[scenario] ?? endpoints.passport;

  const results: Record<string, unknown> = {};

  try {
    const res = await fetch(url, { method: "POST", headers, body });
    const data = await res.json();
    results[scenario] = { status: res.status, data };
  } catch (err) {
    results[scenario] = { error: String(err) };
  }

  return Response.json({
    userCode,
    scenario,
    endpoint: endpoints[scenario],
    results,
    note: "If the webhook URL is registered in Authenticate dashboard, a webhook will fire shortly.",
  });
}
