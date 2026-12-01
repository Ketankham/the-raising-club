import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";


const CAREGIVER_PUBLIC_COLUMNS =
  "user_id, intents, looking_for_paid_work, headline, about, experience_level, rate_amount, rate_unit, hours_per_week_min, hours_per_week_max, service_radius_miles, is_published, created_at, updated_at";

/** Whether the signed-in caregiver has started verification / saved a DOB.
 *  Service-role read, but only ever for the caller's own row. */
async function getOwnCaregiverPrivateFlags(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
): Promise<{ hasAuthenticateUser: boolean; hasDob: boolean }> {
  const none = { hasAuthenticateUser: false, hasDob: false };
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || user.id !== userId) return none;
  const admin = createAdminClient();
  if (!admin) return none;
  const { data } = await admin
    .from("caregiver_profiles")
    .select("authenticate_user_code, date_of_birth")
    .eq("user_id", userId)
    .maybeSingle();
  return { hasAuthenticateUser: !!data?.authenticate_user_code, hasDob: !!data?.date_of_birth };
}

export interface CaregiverProfileData {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  email: string | null;
  phone: string | null;
  zip: string | null;
  avatarUrl: string | null;
  registeredAt: string | null;
  locale: string;
  headline: string | null;
  about: string | null;
  experienceLevel: string | null;
  isPublished: boolean;
  lookingForPaidWork: boolean;
  ages: string[];
  settings: string[];
  experienceTypes: string[];
  languages: { language: string; is_primary: boolean }[];
  availability: { types: string[]; windows: string[]; openness: string[] } | null;
  education: { level: string | null; program: string | null; institution: string | null } | null;
  certifications: { id: string; name: string }[];
  earnedSkills: { id: string; label: string; fromCourse: boolean }[];
  courseCredentials: { certificateId: string; courseTitle: string; courseSlug: string; issuedAt: string }[];
  reviews: { id: string; reviewer_name: string | null; relationship: string | null; rating: number | null; body: string | null }[];
  verifications: { type: string; status: string; metadata?: Record<string, unknown> }[];
  hasAuthenticateUser: boolean;
  hasDob: boolean;
  backgroundCheckVerified: boolean;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapSkills(rows: any[] | null): { id: string; label: string; fromCourse: boolean }[] {
  return (rows ?? [])
    .map((r) => ({ id: r.skill_id, label: r.skills?.label ?? r.skill_id, fromCourse: r.proof === "trc_course" }))
    .sort((a, b) => Number(b.fromCourse) - Number(a.fromCourse) || a.label.localeCompare(b.label));
}
function mapCredsFromRows(rows: any[] | null): { certificateId: string; courseTitle: string; courseSlug: string; issuedAt: string }[] {
  return (rows ?? []).map((r) => ({
    certificateId: r.certificate_id,
    courseTitle: r.course_title,
    courseSlug: r.courses?.slug ?? r.course_slug ?? "",
    issuedAt: r.issued_at,
  }));
}

/** Public/visitor view — reads only published, non-sensitive fields (no email/phone). */
export async function getPublicCaregiverProfile(userId: string): Promise<CaregiverProfileData | null> {
  const supabase = await createClient();

  const { data: pub } = await supabase.rpc("public_caregiver", { uid: userId });
  if (!pub) return null; // not found or not published

  const [ages, settings, langs, exp, avail, edu, certs, reviews, skills, creds] = await Promise.all([
    supabase.from("caregiver_age_groups").select("age").eq("user_id", userId),
    supabase.from("caregiver_care_settings").select("setting").eq("user_id", userId),
    supabase.from("caregiver_languages").select("language, is_primary").eq("user_id", userId),
    supabase.from("caregiver_experience_types").select("exp_type").eq("user_id", userId),
    supabase.from("caregiver_availability").select("*").eq("user_id", userId).maybeSingle(),
    supabase.from("caregiver_education").select("*").eq("user_id", userId).maybeSingle(),
    supabase.from("caregiver_certifications").select("id, name").eq("user_id", userId),
    supabase.from("caregiver_reviews").select("id, reviewer_name, relationship, rating, body").eq("caregiver_user_id", userId).eq("is_published", true),
    supabase.from("caregiver_skill_selections").select("skill_id, proof, skills ( label )").eq("user_id", userId),
    supabase.rpc("public_caregiver_certificates", { uid: userId }),
  ]);

  return {
    userId,
    firstName: pub.firstName,
    lastName: pub.lastInitial || null,
    preferredName: pub.preferredName,
    email: null,
    phone: null,
    zip: pub.zip,
    avatarUrl: pub.avatarUrl,
    registeredAt: pub.registeredAt,
    locale: pub.locale ?? "en",
    headline: pub.headline,
    about: pub.about,
    experienceLevel: pub.experienceLevel,
    isPublished: true,
    lookingForPaidWork: pub.lookingForPaidWork,
    ages: (ages.data ?? []).map((r) => r.age),
    settings: (settings.data ?? []).map((r) => r.setting),
    experienceTypes: (exp.data ?? []).map((r) => r.exp_type),
    languages: langs.data ?? [],
    availability: avail.data ? { types: avail.data.types ?? [], windows: avail.data.windows ?? [], openness: avail.data.openness ?? [] } : null,
    education: edu.data ? { level: edu.data.level, program: edu.data.program, institution: edu.data.institution } : null,
    certifications: certs.data ?? [],
    earnedSkills: mapSkills(skills.data),
    courseCredentials: mapCredsFromRows(creds.data),
    reviews: reviews.data ?? [],
    verifications: [
      ...(pub.idVerified ? [{ type: "identity", status: "verified" }] : []),
      ...(pub.backgroundCheckVerified ? [{ type: "background_check", status: "verified" }] : []),
    ],
    hasAuthenticateUser: false,
    hasDob: false,
    backgroundCheckVerified: !!pub.backgroundCheckVerified,
  };
}

export async function getCaregiverProfile(userId: string): Promise<CaregiverProfileData | null> {
  const supabase = await createClient();

  const [profile, cg, ages, settings, langs, exp, avail, edu, certs, reviews, verifs, skills, creds] = await Promise.all([
    supabase.from("profiles").select("*").eq("id", userId).maybeSingle(),
    // date_of_birth / authenticate_user_code are not readable via the API
    // (0048 §5); `*` would fail. Private flags are fetched below.
    supabase.from("caregiver_profiles").select(CAREGIVER_PUBLIC_COLUMNS).eq("user_id", userId).maybeSingle(),
    supabase.from("caregiver_age_groups").select("age").eq("user_id", userId),
    supabase.from("caregiver_care_settings").select("setting").eq("user_id", userId),
    supabase.from("caregiver_languages").select("language, is_primary").eq("user_id", userId),
    supabase.from("caregiver_experience_types").select("exp_type").eq("user_id", userId),
    supabase.from("caregiver_availability").select("*").eq("user_id", userId).maybeSingle(),
    supabase.from("caregiver_education").select("*").eq("user_id", userId).maybeSingle(),
    supabase.from("caregiver_certifications").select("id, name").eq("user_id", userId),
    supabase.from("caregiver_reviews").select("id, reviewer_name, relationship, rating, body").eq("caregiver_user_id", userId).eq("is_published", true),
    supabase.from("verifications").select("type, status, metadata").eq("user_id", userId),
    supabase.from("caregiver_skill_selections").select("skill_id, proof, skills ( label )").eq("user_id", userId),
    supabase.from("certificates").select("certificate_id, course_title, issued_at, courses ( slug )").eq("user_id", userId).is("revoked_at", null).order("issued_at", { ascending: false }),
  ]);

  if (!profile.data) return null;
  const p = profile.data;
  const c = cg.data;
  const priv = await getOwnCaregiverPrivateFlags(supabase, userId);

  return {
    userId,
    firstName: p.first_name,
    lastName: p.last_name,
    preferredName: p.preferred_name,
    email: p.email,
    phone: p.phone,
    zip: p.zip_code,
    avatarUrl: p.avatar_url,
    registeredAt: p.registered_at,
    locale: p.locale ?? "en",
    headline: c?.headline ?? null,
    about: c?.about ?? null,
    experienceLevel: c?.experience_level ?? null,
    isPublished: c?.is_published ?? false,
    lookingForPaidWork: c?.looking_for_paid_work ?? false,
    ages: (ages.data ?? []).map((r) => r.age),
    settings: (settings.data ?? []).map((r) => r.setting),
    experienceTypes: (exp.data ?? []).map((r) => r.exp_type),
    languages: langs.data ?? [],
    availability: avail.data
      ? { types: avail.data.types ?? [], windows: avail.data.windows ?? [], openness: avail.data.openness ?? [] }
      : null,
    education: edu.data ? { level: edu.data.level, program: edu.data.program, institution: edu.data.institution } : null,
    certifications: certs.data ?? [],
    earnedSkills: mapSkills(skills.data),
    courseCredentials: mapCredsFromRows(creds.data),
    reviews: reviews.data ?? [],
    verifications: verifs.data ?? [],
    hasAuthenticateUser: priv.hasAuthenticateUser,
    hasDob: priv.hasDob,
    backgroundCheckVerified: (verifs.data ?? []).some((v) => v.type === "background_check" && v.status === "verified"),
  };
}
