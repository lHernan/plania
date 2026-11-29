import { isAiQuotaExceeded } from "@/lib/ai/quota-client";
import { authHeaders } from "@/lib/auth-headers";
import { supabase } from "@/lib/supabase";
import type { ClockSample } from "./sync";
import type { GuideNarration, GuideParticipant, GuideSession, GuideSettings, NarrationKind } from "./types";

/**
 * The browser side of Tachao Guide: session RPCs (RLS and host checks live in
 * src/lib/guide_migration.sql) and the two server routes that spend AI or reach Wikipedia.
 */

export type GuideError =
  | "offline" | "forbidden" | "not_host" | "session_exists" | "session_ended" | "stale" | "host_active"
  | "already_narrated" | "busy" | "no_place" | "no_facts" | "session_limit" | "quota_exceeded" | "failed";

export type GuideResult<T> = { ok: true; data: T } | { ok: false; error: GuideError; narrationId?: string };

type RpcError = { message?: string } | null;

const RPC_ERRORS: Array<[string, GuideError]> = [
  ["guide_session_exists", "session_exists"],
  ["guide_not_host", "not_host"],
  ["guide_session_ended", "session_ended"],
  ["guide_stale_state", "stale"],
  ["guide_host_active", "host_active"],
  ["guide_forbidden", "forbidden"],
];

function rpcError(error: RpcError): GuideError {
  const message = error?.message ?? "";
  return RPC_ERRORS.find(([code]) => message.includes(code))?.[1] ?? "failed";
}

function offline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<GuideResult<T>> {
  if (offline()) return { ok: false, error: "offline" };
  try {
    const { data, error } = await supabase.rpc(fn, args);
    if (error) return { ok: false, error: rpcError(error) };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** The trip's live session, its narrations and participants. */
export async function loadLiveSession(tripId: string): Promise<GuideResult<{ session: GuideSession | null; narrations: GuideNarration[]; participants: GuideParticipant[] }>> {
  try {
    const { data, error } = await supabase.from("guide_sessions").select("*").eq("trip_id", tripId).neq("status", "ended").maybeSingle();
    if (error) return { ok: false, error: "failed" };
    const session = data as GuideSession | null;
    if (!session) return { ok: true, data: { session: null, narrations: [], participants: [] } };
    const [narrations, participants] = await Promise.all([
      supabase.from("guide_narrations").select("*").eq("session_id", session.id).order("sequence_number", { ascending: true }),
      supabase.from("guide_participants").select("*").eq("session_id", session.id).is("left_at", null),
    ]);
    if (narrations.error || participants.error) return { ok: false, error: "failed" };
    return { ok: true, data: { session, narrations: (narrations.data ?? []) as GuideNarration[], participants: (participants.data ?? []) as GuideParticipant[] } };
  } catch {
    return { ok: false, error: offline() ? "offline" : "failed" };
  }
}

export function startSession(tripId: string, settings: GuideSettings) {
  return rpc<GuideSession>("guide_start_session", {
    p_trip_id: tripId,
    p_language: settings.language,
    p_voice: settings.voice,
    p_personality: settings.personality,
    p_mode: settings.mode,
    p_intensity: settings.intensity,
  });
}

export const joinSession = (sessionId: string) => rpc<null>("guide_join_session", { p_session_id: sessionId });
export const leaveSession = (sessionId: string) => rpc<null>("guide_leave_session", { p_session_id: sessionId });
export const takeOverSession = (sessionId: string) => rpc<GuideSession>("guide_take_over", { p_session_id: sessionId });

export type ControlAction = "pause" | "resume" | "restart" | "skip" | "end";

export function controlSession(sessionId: string, action: ControlAction, expectedVersion?: number) {
  return rpc<GuideSession>("guide_control", { p_session_id: sessionId, p_action: action, p_expected_version: expectedVersion ?? null });
}

export function updateSettings(sessionId: string, settings: GuideSettings) {
  return rpc<GuideSession>("guide_update_settings", {
    p_session_id: sessionId,
    p_language: settings.language,
    p_voice: settings.voice,
    p_personality: settings.personality,
    p_mode: settings.mode,
    p_intensity: settings.intensity,
  });
}

export type HostState = { activity: GuideSession["host_activity"]; currentPlaceId: string | null; nextPlaceId: string | null; nextDistanceM: number | null };

export function heartbeat(sessionId: string, host?: HostState) {
  return rpc<null>("guide_heartbeat", {
    p_session_id: sessionId,
    p_activity: host?.activity ?? null,
    p_current_place: host?.currentPlaceId ?? null,
    p_next_place: host?.nextPlaceId ?? null,
    p_next_distance_m: host?.nextDistanceM === null || host?.nextDistanceM === undefined ? null : Math.round(host.nextDistanceM),
  });
}

/** One sample of the server clock for estimateClockOffset. */
export async function sampleServerClock(): Promise<ClockSample | null> {
  try {
    const sentAt = Date.now();
    const { data, error } = await supabase.rpc("guide_server_now");
    const receivedAt = Date.now();
    const serverTime = typeof data === "string" ? Date.parse(data) : NaN;
    if (error || !Number.isFinite(serverTime)) return null;
    return { sentAt, serverTime, receivedAt };
  } catch {
    return null;
  }
}

export type NearbyGuidePlace = { id: string; name: string; latitude: number; longitude: number; category: string | null; importance: number };

export async function fetchGuidePlaces(sessionId: string, position: { lat: number; lon: number; speed: number | null }): Promise<GuideResult<NearbyGuidePlace[]>> {
  if (offline()) return { ok: false, error: "offline" };
  try {
    const response = await fetch("/api/guide/places", {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify({ sessionId, ...position }),
    });
    const body = (await response.json().catch(() => null)) as { places?: NearbyGuidePlace[]; error?: string } | null;
    if (!response.ok || !Array.isArray(body?.places)) return { ok: false, error: body?.error === "not_host" ? "not_host" : "failed" };
    return { ok: true, data: body.places };
  } catch {
    return { ok: false, error: "failed" };
  }
}

const NARRATE_ERRORS: Record<string, GuideError> = {
  already_narrated: "already_narrated",
  busy: "busy",
  no_place: "no_place",
  no_facts: "no_facts",
  session_limit: "session_limit",
  session_ended: "session_ended",
  not_host: "not_host",
};

/** Asks the server for one shared narration; it reaches everyone through the session. */
export async function requestNarration(sessionId: string, kind: NarrationKind, placeId?: string): Promise<GuideResult<null>> {
  if (offline()) return { ok: false, error: "offline" };
  try {
    const now = new Date();
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const response = await fetch("/api/guide/narrate", {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify({ sessionId, kind, ...(placeId ? { placeId } : {}), localDate }),
    });
    if (await isAiQuotaExceeded(response)) return { ok: false, error: "quota_exceeded" };
    if (response.ok) return { ok: true, data: null };
    const body = (await response.json().catch(() => null)) as { error?: string; narrationId?: string } | null;
    return { ok: false, error: NARRATE_ERRORS[body?.error ?? ""] ?? "failed", narrationId: body?.narrationId };
  } catch {
    return { ok: false, error: "failed" };
  }
}

const PHOTO_ERRORS: Record<string, GuideError> = {
  busy: "busy",
  session_limit: "session_limit",
  session_ended: "session_ended",
  not_host: "not_host",
};

/**
 * Sends the host's photo (a downscaled JPEG data URL) to be identified. A recognised nearby place
 * comes back to be narrated from its article; otherwise the server already shared what it shows.
 */
export async function explainPhoto(
  sessionId: string,
  image: string,
  position?: { lat: number; lon: number } | null,
): Promise<GuideResult<{ place: { id: string; name: string } | null }>> {
  if (offline()) return { ok: false, error: "offline" };
  try {
    const response = await fetch("/api/guide/photo", {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify({ sessionId, image, ...(position ? { lat: position.lat, lon: position.lon } : {}) }),
    });
    if (await isAiQuotaExceeded(response)) return { ok: false, error: "quota_exceeded" };
    const body = (await response.json().catch(() => null)) as { error?: string; place?: { id: string; name: string } } | null;
    if (!response.ok) return { ok: false, error: PHOTO_ERRORS[body?.error ?? ""] ?? "failed" };
    return { ok: true, data: { place: body?.place ?? null } };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** A short-lived link to a narration's MP3 (the storage policy checks membership). */
export async function audioUrl(path: string): Promise<string | null> {
  try {
    const { data, error } = await supabase.storage.from("guide-audio").createSignedUrl(path, 60 * 60);
    return error ? null : data?.signedUrl ?? null;
  } catch {
    return null;
  }
}

export async function loadFavorites(narrationIds: string[]): Promise<Set<string>> {
  if (narrationIds.length === 0) return new Set();
  try {
    const { data } = await supabase.from("guide_favorites").select("narration_id").in("narration_id", narrationIds);
    return new Set(((data ?? []) as Array<{ narration_id: string }>).map((row) => row.narration_id));
  } catch {
    return new Set();
  }
}

export async function setFavorite(narrationId: string, favorite: boolean): Promise<boolean> {
  try {
    const { error } = favorite
      ? await supabase.from("guide_favorites").insert({ narration_id: narrationId })
      : await supabase.from("guide_favorites").delete().eq("narration_id", narrationId);
    return !error;
  } catch {
    return false;
  }
}
