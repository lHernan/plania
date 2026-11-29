/**
 * Tachao Guide: shared types and limits (odd/tasks/tachao-guide.md).
 * The value lists mirror the CHECK constraints of src/lib/guide_migration.sql.
 */

export const GUIDE_LANGUAGES = ["es", "en"] as const;
export type GuideLanguage = (typeof GUIDE_LANGUAGES)[number];

/** OpenAI speech voices offered to the host. */
export const GUIDE_VOICES = ["coral", "sage", "ash", "nova", "onyx", "ballad", "alloy", "echo", "fable", "shimmer"] as const;
export type GuideVoice = (typeof GUIDE_VOICES)[number];

export const GUIDE_PERSONALITIES = ["storyteller", "historian", "comedian"] as const;
export type GuidePersonality = (typeof GUIDE_PERSONALITIES)[number];

export const GUIDE_MODES = ["auto", "manual"] as const;
export type GuideMode = (typeof GUIDE_MODES)[number];

/** How often the guide speaks up on its own. */
export const GUIDE_INTENSITIES = ["calm", "normal", "lively"] as const;
export type GuideIntensity = (typeof GUIDE_INTENSITIES)[number];

/** intro: what this place is (reusable); curious: one surprising fact; more: the story goes on. */
export const NARRATION_KINDS = ["intro", "curious", "more"] as const;
export type NarrationKind = (typeof NARRATION_KINDS)[number];
/** photo: what the host photographed, when no nearby article matches it (only what is visible). */
export type StoredNarrationKind = NarrationKind | "photo";

export type GuideSessionStatus = "active" | "paused" | "ended";
export type HostActivity = "locating" | "searching" | "listening" | "unavailable";

/** Narrations one session may generate. Same number inside guide_claim_generation() (a test compares them). */
export const GUIDE_SESSION_NARRATION_LIMIT = 60;

export type GuideSettings = {
  language: GuideLanguage;
  voice: GuideVoice;
  personality: GuidePersonality;
  mode: GuideMode;
  intensity: GuideIntensity;
};

export type GuideSession = GuideSettings & {
  id: string;
  trip_id: string;
  host_user_id: string;
  status: GuideSessionStatus;
  current_narration_id: string | null;
  playback_started_at: string | null;
  paused_position_ms: number | null;
  current_place_id: string | null;
  next_place_id: string | null;
  next_place_distance_m: number | null;
  host_activity: HostActivity;
  version: number;
  started_at: string;
  ended_at: string | null;
};

export type GuideNarration = {
  id: string;
  session_id: string;
  place_id: string | null;
  kind: StoredNarrationKind;
  title: string;
  narration_text: string;
  audio_path: string | null;
  duration_ms: number | null;
  sequence_number: number;
  language: GuideLanguage;
  created_at: string;
};

/** A point of interest as the guide knows it: the facts come from its source article. */
export type GuidePlace = {
  id: string;
  external_place_id: string;
  name: string;
  latitude: number;
  longitude: number;
  category: string | null;
  description: string | null;
  source_url: string | null;
};

export type GuideParticipant = { session_id: string; user_id: string; joined_at: string; last_seen_at: string; left_at: string | null };

export function isGuideLanguage(value: unknown): value is GuideLanguage {
  return typeof value === "string" && (GUIDE_LANGUAGES as readonly string[]).includes(value);
}

export function isNarrationKind(value: unknown): value is NarrationKind {
  return typeof value === "string" && (NARRATION_KINDS as readonly string[]).includes(value);
}
