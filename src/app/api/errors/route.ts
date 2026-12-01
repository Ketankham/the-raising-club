import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

// Client error reporter. Open to any visitor (errors happen before sign-in too),
// so every field is bounded and the user id comes ONLY from the session.
const MAX_BODY_BYTES = 32 * 1024;
const MAX_METADATA_BYTES = 8 * 1024;

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.slice(0, max);
  return t.length ? t : null;
}

export async function POST(req: NextRequest) {
  try {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) return NextResponse.json({ ok: false }, { status: 413 });
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) return NextResponse.json({ ok: false }, { status: 413 });

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    if (!body || typeof body !== "object") return NextResponse.json({ ok: false }, { status: 400 });

    const message = str(body.message, 2000);
    if (!message) return NextResponse.json({ ok: false }, { status: 400 });

    let metadata: Record<string, unknown> = {};
    if (body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)) {
      const serialized = JSON.stringify(body.metadata);
      metadata =
        serialized.length <= MAX_METADATA_BYTES
          ? (body.metadata as Record<string, unknown>)
          : { truncated: true, preview: serialized.slice(0, 1000) };
    }

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    await supabase.from("user_error_logs").insert({
      user_id: user?.id ?? null,
      page_url: str(body.pageUrl, 1000),
      component: str(body.component, 200),
      error_type: str(body.errorType, 100) ?? "unknown",
      message,
      stack: str(body.stack, 5000),
      metadata,
    });

    return NextResponse.json({ ok: true });
  } catch {
    // Never let the error logger itself crash the app
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
