import type { SupabaseClient } from "@supabase/supabase-js";

export interface ModuleContent {
  body: string | null;
  videoUrl: string | null;
  resources: Map<string, { url: string | null; filePath: string | null }>;
}

/**
 * Module bodies, video URLs and resource links are hidden from direct table
 * reads (migration 0048 §16) so paid content can't be pulled without buying.
 * `course_content()` returns them only to course managers, for free published
 * courses, or to learners with an active/completed enrollment — otherwise null
 * (the caller then renders the outline only).
 */
export async function fetchCourseContent(
  supabase: SupabaseClient,
  courseId: string,
): Promise<Map<string, ModuleContent> | null> {
  const { data, error } = await supabase.rpc("course_content", { target_course: courseId });
  if (error) {
    console.error("[courses] course_content failed:", error.message);
    return null;
  }
  if (!Array.isArray(data)) return null;
  const map = new Map<string, ModuleContent>();
  for (const m of data as {
    id: string;
    body: string | null;
    videoUrl: string | null;
    resources: { id: string; url: string | null; filePath: string | null }[];
  }[]) {
    map.set(m.id, {
      body: m.body,
      videoUrl: m.videoUrl,
      resources: new Map((m.resources ?? []).map((r) => [r.id, { url: r.url, filePath: r.filePath }])),
    });
  }
  return map;
}
