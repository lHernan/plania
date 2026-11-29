import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { runAiVisionPages } from "@/lib/ai/provider";
import { enforceAiQuota } from "@/lib/ai/quota";
import { distanceMeters } from "@/lib/guide/decision";
import { NARRATION_MAX_TOKENS } from "@/lib/guide/narration";
import { buildPhotoPrompts, isPhotoDataUrl, MAX_PHOTO_CANDIDATES, parsePhotoReply } from "@/lib/guide/photo";
import { speakNarration } from "@/lib/guide/speak";
import type { GuideLanguage, GuidePersonality, GuideVoice } from "@/lib/guide/types";
import { searchNearbyPlaces, searchPlaceByName, type DiscoveredPlace } from "@/lib/guide/wikipedia";
import { getAuthClient, getServiceRoleSupabase } from "@/lib/supabase-server";

/**
 * The host photographs what they want explained. The photo is identified among the Wikipedia
 * articles around the host, or as a well-known landmark looked up on Wikipedia by name: the
 * article found is cached in guide_places and returned, so the client asks
 * /api/guide/narrate for it and the story comes from its article. Without a match, Tachi tells
 * only what the photo shows, published to everyone as a 'photo' narration with no place.
 * The photo and the position are used for this one request and never stored or logged.
 */

const PLAYBACK_LEAD_MS = 2500;
/** Close enough to be in the photo (large buildings are often shot from across a square or a bay). */
const PHOTO_RADIUS_M = 1000;
/** The group is standing in front of it: a model that does not answer soon gives way to the next one. */
const PHOTO_MODEL_TIMEOUT_MS = 25_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SessionRow = {
  id: string;
  host_user_id: string;
  status: string;
  language: GuideLanguage;
  voice: GuideVoice;
  personality: GuidePersonality;
};

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

function isCoordinate(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= max;
}

/** The articles around the host, nearest first; none without a position or when Wikipedia fails. */
async function nearbyCandidates(language: GuideLanguage, lat: unknown, lon: unknown): Promise<DiscoveredPlace[]> {
  if (!isCoordinate(lat, 90) || !isCoordinate(lon, 180)) return [];
  try {
    const found = await searchNearbyPlaces(language, lat, lon, PHOTO_RADIUS_M);
    return found
      .map((place) => ({ place, distance: distanceMeters(lat, lon, place.latitude, place.longitude) }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, MAX_PHOTO_CANDIDATES)
      .map(({ place }) => place);
  } catch (error) {
    console.error("Guide photo places lookup failed:", error instanceof Error ? error.message : "unknown error");
    return [];
  }
}

/** The article of a landmark the model recognised by name; none when Wikipedia has no place. */
async function landmarkPlace(language: GuideLanguage, landmark: string | null): Promise<DiscoveredPlace | null> {
  if (!landmark) return null;
  try {
    return await searchPlaceByName(language, landmark);
  } catch (error) {
    console.error("Guide photo landmark lookup failed:", error instanceof Error ? error.message : "unknown error");
    return null;
  }
}

/** Stores the place in the shared cache (public facts only) so narrations can reference it. */
async function cachePlace(admin: ReturnType<typeof getServiceRoleSupabase>, place: DiscoveredPlace): Promise<{ id: string; name: string } | null> {
  const { data, error } = await admin
    .from("guide_places")
    .upsert([{
      external_place_id: place.external_place_id,
      name: place.name,
      latitude: place.latitude,
      longitude: place.longitude,
      category: place.category,
      description: place.description,
      source_url: place.source_url,
      fetched_at: new Date().toISOString(),
    }], { onConflict: "external_place_id" })
    .select("id, name");
  const row = (data as Array<{ id: string; name: string }> | null)?.[0];
  return error || !row ? null : { id: row.id, name: row.name };
}

export async function POST(request: Request) {
  // Spends AI and speech credits: registered users only (not anonymous guests).
  const supabase = getAuthClient(request);
  const { data: authData, error: authError } = await supabase.auth.getUser();
  const user = authData?.user;
  if (authError || !user || user.is_anonymous) return fail("unauthorized", 401);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const sessionId = typeof body?.sessionId === "string" && UUID.test(body.sessionId) ? body.sessionId : null;
  if (!sessionId || !isPhotoDataUrl(body?.image)) return fail("invalid_body", 400);
  const image = body.image;

  const { data: sessionData } = await supabase.from("guide_sessions").select("*").eq("id", sessionId).maybeSingle();
  const session = sessionData as SessionRow | null;
  if (!session) return fail("session_not_found", 404);
  if (session.status === "ended") return fail("session_ended", 409);
  // Choosing what the group hears about is the host's, as with picking a place.
  if (session.host_user_id !== user.id) return fail("not_host", 403);

  const claim = await supabase.rpc("guide_claim_generation", { p_session_id: session.id });
  if (claim.error) {
    const message = claim.error.message ?? "";
    if (message.includes("guide_session_limit")) return fail("session_limit", 429);
    if (message.includes("guide_forbidden")) return fail("forbidden", 403);
    return fail("guide_unavailable", 503);
  }
  if (claim.data !== true) return fail("busy", 409);
  const release = () => supabase.rpc("guide_release_generation", { p_session_id: session.id });

  try {
    const blocked = await enforceAiQuota(supabase, "guide");
    if (blocked) {
      await release();
      return blocked;
    }

    const candidates = await nearbyCandidates(session.language, body.lat, body.lon);
    let raw: string;
    try {
      const prompts = buildPhotoPrompts({
        language: session.language,
        personality: session.personality,
        candidates: candidates.map((place) => ({ name: place.name, category: place.category })),
      });
      raw = await runAiVisionPages(prompts.system, prompts.user, [image], { maxTokens: NARRATION_MAX_TOKENS, timeoutMs: PHOTO_MODEL_TIMEOUT_MS });
    } catch {
      await release();
      return fail("ai_unavailable", 503);
    }
    const reply = parsePhotoReply(raw, candidates.length);
    if (!reply) {
      await release();
      return fail("ai_invalid", 502);
    }

    const admin = getServiceRoleSupabase();
    // A known place: cache it and let the client narrate it from its article.
    const known = "match" in reply ? candidates[reply.match] : await landmarkPlace(session.language, reply.landmark);
    if (known) {
      const row = await cachePlace(admin, known);
      await release();
      if (!row) return fail("places_unavailable", 502);
      return NextResponse.json({ place: row });
    }
    if ("match" in reply || !reply.narration) {
      // A landmark name without an article and without a visual narration: nothing reliable to tell.
      await release();
      return fail("ai_invalid", 502);
    }

    const narrationId = randomUUID();
    const { title, text } = reply.narration;
    const { audioPath, durationMs } = await speakNarration(
      admin,
      { sessionId: session.id, narrationId },
      text,
      { voice: session.voice, personality: session.personality, language: session.language },
    );
    const { data: narration, error: publishError } = await admin.rpc("guide_publish_narration", {
      p_session_id: session.id,
      p_narration_id: narrationId,
      p_place_id: null,
      p_kind: "photo",
      p_title: title,
      p_text: text,
      p_audio_path: audioPath,
      p_duration_ms: durationMs,
      p_requested_by: user.id,
      p_lead_ms: PLAYBACK_LEAD_MS,
    });
    if (publishError) {
      await release();
      const ended = publishError.message?.includes("guide_session_ended");
      return fail(ended ? "session_ended" : "publish_failed", ended ? 409 : 500);
    }
    return NextResponse.json({ narration, audio: Boolean(audioPath) });
  } catch (error) {
    // Never log the photo; the error message carries none of it.
    console.error("Guide photo failed:", error instanceof Error ? error.message : "unknown error");
    await release();
    return fail("photo_failed", 500);
  }
}
