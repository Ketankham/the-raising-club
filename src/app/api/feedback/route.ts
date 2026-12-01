import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

// Node runtime so we can use Buffer for base64 image encoding.
export const runtime = "nodejs";

const GH_API = "https://api.github.com";
const OWNER = process.env.GITHUB_REPO_OWNER || "Ketankham";
const REPO = process.env.GITHUB_REPO_NAME || "the-raising-club";
// Screenshots are committed here (kept off the production branch so they
// never trigger a deploy — see vercel.json git.deploymentEnabled).
const ASSET_BRANCH = "feedback-assets";

// Abuse limits: this endpoint opens GitHub issues and commits files.
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 5000;
const MAX_URL = 1000;
// Server-derived extension per allowed MIME type (never trust the client's).
const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const ALLOWED_TYPES = new Set(["bug", "improvement", "idea"]);

function jsonError(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

function ghHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

// Ensure the asset branch exists; create it from the default branch if not.
async function ensureAssetBranch(token: string): Promise<boolean> {
  const existing = await fetch(
    `${GH_API}/repos/${OWNER}/${REPO}/git/ref/heads/${ASSET_BRANCH}`,
    { headers: ghHeaders(token) },
  );
  if (existing.ok) return true;

  const repoRes = await fetch(`${GH_API}/repos/${OWNER}/${REPO}`, {
    headers: ghHeaders(token),
  });
  if (!repoRes.ok) return false;
  const base = ((await repoRes.json()) as { default_branch?: string }).default_branch || "main";

  const baseRef = await fetch(
    `${GH_API}/repos/${OWNER}/${REPO}/git/ref/heads/${base}`,
    { headers: ghHeaders(token) },
  );
  if (!baseRef.ok) return false;
  const sha = ((await baseRef.json()) as { object?: { sha?: string } }).object?.sha;
  if (!sha) return false;

  const created = await fetch(`${GH_API}/repos/${OWNER}/${REPO}/git/refs`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ ref: `refs/heads/${ASSET_BRANCH}`, sha }),
  });
  return created.ok;
}

// Commit the screenshot to the asset branch and return an inline-renderable URL.
async function uploadScreenshot(
  token: string,
  file: File,
  issueNumber: number,
): Promise<string | null> {
  try {
    if (!(await ensureAssetBranch(token))) return null;
    const ext = IMAGE_EXT[file.type];
    if (!ext) return null;
    const buffer = Buffer.from(await file.arrayBuffer());
    const path = `screenshots/issue-${issueNumber}-${Date.now()}.${ext}`;

    const put = await fetch(
      `${GH_API}/repos/${OWNER}/${REPO}/contents/${path}`,
      {
        method: "PUT",
        headers: ghHeaders(token),
        body: JSON.stringify({
          message: `feedback: screenshot for #${issueNumber}`,
          content: buffer.toString("base64"),
          branch: ASSET_BRANCH,
        }),
      },
    );
    if (!put.ok) return null;
    return `https://github.com/${OWNER}/${REPO}/blob/${ASSET_BRANCH}/${path}?raw=true`;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  // Signed-in (non-anonymous) users only: this endpoint creates public GitHub
  // issues and commits files, so it must not be open to anonymous spam.
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || user.is_anonymous) {
    return jsonError("Please sign in to send feedback.", 401);
  }

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error("[feedback] GITHUB_TOKEN is not configured");
    return jsonError("Feedback isn’t available right now. Please try again later.", 503);
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return jsonError("Invalid form data.", 400);
  }

  const rawType = String(formData.get("type") || "bug");
  const type = ALLOWED_TYPES.has(rawType) ? rawType : "bug";
  const title = String(formData.get("title") || "").trim().slice(0, MAX_TITLE);
  const description = String(formData.get("description") || "").trim().slice(0, MAX_DESCRIPTION);
  const pageUrl = String(formData.get("pageUrl") || "").trim().slice(0, MAX_URL);
  // Reporter identity comes from the session, never from the form.
  const email = user.email ?? "";
  // Optional follow-up address typed into the form — shown as unverified.
  const followUp = String(formData.get("email") || "").trim().slice(0, 254);
  const rawScreenshot = formData.get("screenshot");
  const screenshot = rawScreenshot instanceof File ? rawScreenshot : null;

  if (!title) return jsonError("Title is required.", 400);
  if (!description) return jsonError("Description is required.", 400);
  if (screenshot && screenshot.size > 0) {
    if (screenshot.size > MAX_SCREENSHOT_BYTES) {
      return jsonError("Screenshot is too large (max 5 MB).", 413);
    }
    if (!IMAGE_EXT[screenshot.type]) {
      return jsonError("Screenshot must be a PNG, JPEG, GIF or WebP image.", 415);
    }
  }

  const typeLabel =
    type === "bug" ? "Bug" : type === "improvement" ? "Improvement" : "Idea";

  const buildBody = (screenshotMd = "") =>
    [
      "## Description",
      description,
      "",
      `**Page:** ${pageUrl || "—"}`,
      `**Reporter:** ${email || user.id}`,
      followUp && followUp !== email ? `**Follow-up email (unverified):** ${followUp}` : "",
      screenshotMd,
    ]
      .join("\n")
      .trim();

  // 1) Create the issue
  const ghRes = await fetch(`${GH_API}/repos/${OWNER}/${REPO}/issues`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({
      title: `[${typeLabel}] ${title}`,
      body: buildBody(),
      labels: [type, "feedback"],
    }),
  });

  if (!ghRes.ok) {
    // Log the upstream detail server-side; never echo it to the client.
    console.error("[feedback] GitHub issue creation failed:", ghRes.status, await ghRes.text());
    return jsonError("Could not send feedback right now. Please try again later.", 502);
  }

  const issue = (await ghRes.json()) as { html_url: string; number: number };

  // 2) Attach screenshot (commit to asset branch, embed in body)
  if (screenshot && screenshot.size > 0) {
    const url = await uploadScreenshot(token, screenshot, issue.number);
    if (url) {
      await fetch(
        `${GH_API}/repos/${OWNER}/${REPO}/issues/${issue.number}`,
        {
          method: "PATCH",
          headers: ghHeaders(token),
          body: JSON.stringify({
            body: buildBody(`\n## Screenshot\n![Screenshot](${url})`),
          }),
        },
      );
    }
  }

  return NextResponse.json({
    issueUrl: issue.html_url,
    issueNumber: issue.number,
  });
}
