import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { runAiPrompt } from "@/lib/ai/provider";
import { enforceAiQuota } from "@/lib/ai/quota";
import { mp3DurationMs } from "@/lib/guide/mp3";
import { buildNarrationPrompts, parseNarration, readingTimeMs } from "@/lib/guide/narration";
import { synthesizeSpeech } from "@/lib/guide/tts";
import { isNarrationKind, type GuideLanguage, type GuidePersonality, type GuideVoice, type NarrationKind } from "@/lib/guide/types";
import { fetchArticleText } from "@/lib/guide/wikipedia";
import { getAuthClient, getServiceRoleSupabase } from "@/lib/supabase-server";

/**
 * One narration for the whole group (S4, S5, S9, odd/tasks/tachao-guide.md). It is generated
 * once, from the facts of one place only, spoken by OpenAI, stored in 'guide-audio' and published
 * to every participant through the session row. The host picks the place (what its GPS found);
 * any participant may ask about the place the group is at, for a curious fact or for more.
 */

/** Time every device gets to load the audio before second 0 plays for everyone. */
const PLAYBACK_LEAD_MS = 2500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type SessionRow = {
  id: string;
  trip_id: string;
  host_user_id: string;
  status: string;
  language: GuideLanguage;
  voice: GuideVoice;
  personality: GuidePersonality;
  current_place_id: string | null;
  current_narration_id: string | null;
};
type PlaceRow = { id: string; external_place_id: string; name: string; category: string | null; description: string | null };
type NarrationRow = { id: string; place_id: string | null; title: string; narration_text: string; audio_path: string | null; duration_ms: number | null };
type Client = ReturnType<typeof getAuthClient>;

function fail(error: string, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error, ...extra }, { status });
}

/** The activities planned for the host's local day, so stories can connect with the plan. */
async function todaysPlan(client: Client, tripId: string, localDate: string | null): Promise<string[]> {
  if (!localDate) return [];
  const { data: days } = await client.from("trip_days").select("id").eq("trip_id", tripId).eq("date", localDate);
  const dayIds = ((days ?? []) as Array<{ id: string }>).map((day) => day.id);
  if (dayIds.length === 0) return [];
  const { data: activities } = await client.from("activities").select("title").eq("trip_id", tripId).in("day_id", dayIds);
  return ((activities ?? []) as Array<{ title: string }>).map((activity) => activity.title).filter(Boolean).slice(0, 12);
}

/** The intro of this place already told in this session, if any. */
async function toldIntro(client: Client, sessionId: string, placeId: string): Promise<string | null> {
  const { data } = await client
    .from("guide_narrations")
    .select("id")
    .eq("session_id", sessionId)
    .eq("place_id", placeId)
    .eq("kind", "intro")
    .limit(1)
    .maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

/** Which place the narration is about. */
async function targetPlace(client: Client, session: SessionRow, kind: NarrationKind, placeId: string | null): Promise<string | null> {
  if (placeId) return placeId;
  if (kind === "more" && session.current_narration_id) {
    const { data } = await client.from("guide_narrations").select("place_id").eq("id", session.current_narration_id).maybeSingle();
    const current = (data as { place_id: string | null } | null)?.place_id;
    if (current) return current;
  }
  return session.current_place_id;
}

export async function POST(request: Request) {
  // Spends AI and speech credits: registered users only (not anonymous guests).
  const supabase = getAuthClient(request);
  const { data: authData, error: authError } = await supabase.auth.getUser();
  const user = authData?.user;
  if (authError || !user || user.is_anonymous) return fail("unauthorized", 401);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const sessionId = typeof body?.sessionId === "string" && UUID.test(body.sessionId) ? body.sessionId : null;
  const kind = body?.kind;
  const placeId = typeof body?.placeId === "string" && UUID.test(body.placeId) ? body.placeId : null;
  const localDate = typeof body?.localDate === "string" && DATE.test(body.localDate) ? body.localDate : null;
  if (!sessionId || !isNarrationKind(kind)) return fail("invalid_body", 400);

  // The caller's own client: a session they cannot see does not exist for them.
  const { data: sessionData } = await supabase.from("guide_sessions").select("*").eq("id", sessionId).maybeSingle();
  const session = sessionData as SessionRow | null;
  if (!session) return fail("session_not_found", 404);
  if (session.status === "ended") return fail("session_ended", 409);
  if (placeId && session.host_user_id !== user.id) return fail("not_host", 403);

  const placeTarget = await targetPlace(supabase, session, kind, placeId);
  if (!placeTarget) return fail("no_place", 409);

  if (kind === "intro") {
    const told = await toldIntro(supabase, session.id, placeTarget);
    if (told) return fail("already_narrated", 409, { narrationId: told });
  }

  const { data: placeData } = await supabase
    .from("guide_places")
    .select("id, external_place_id, name, category, description")
    .eq("id", placeTarget)
    .maybeSingle();
  const place = placeData as PlaceRow | null;
  if (!place) return fail("place_not_found", 404);

  // One generation at a time per session, and the per-session limit.
  const claim = await supabase.rpc("guide_claim_generation", { p_session_id: session.id });
  if (claim.error) {
    const message = claim.error.message ?? "";
    if (message.includes("guide_session_limit")) return fail("session_limit", 429);
    if (message.includes("guide_forbidden")) return fail("forbidden", 403);
    return fail("guide_unavailable", 503);
  }
  if (claim.data !== true) return fail("busy", 409);
  const release = () => supabase.rpc("guide_release_generation", { p_session_id: session.id });

  // Another request may have told this place between the first check and the claim.
  if (kind === "intro") {
    const told = await toldIntro(supabase, session.id, placeTarget);
    if (told) {
      await release();
      return fail("already_narrated", 409, { narrationId: told });
    }
  }

  try {
    const admin = getServiceRoleSupabase();
    let title: string;
    let text: string;
    let audioPath: string | null = null;
    let durationMs: number | null = null;
    const narrationId = randomUUID();

    // The story of a place in this language, voice and personality may already exist: same file.
    const { data: reusedData } = kind === "intro"
      ? await admin
          .from("guide_narrations")
          .select("title, narration_text, audio_path, duration_ms")
          .eq("place_id", place.id)
          .eq("language", session.language)
          .eq("voice", session.voice)
          .eq("personality", session.personality)
          .eq("kind", "intro")
          .not("audio_path", "is", null)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle()
      : { data: null };
    const reused = reusedData as Pick<NarrationRow, "title" | "narration_text" | "audio_path" | "duration_ms"> | null;

    if (reused) {
      title = reused.title;
      text = reused.narration_text;
      audioPath = reused.audio_path;
      durationMs = reused.duration_ms;
    } else {
      const blocked = await enforceAiQuota(supabase, "guide");
      if (blocked) {
        await release();
        return blocked;
      }

      // Beyond the introduction the whole article gives new material; never anything else.
      const sourceText = kind === "intro"
        ? place.description
        : (await fetchArticleText(place.external_place_id).catch(() => null)) ?? place.description;
      if (!sourceText) {
        await release();
        return fail("no_facts", 422);
      }

      // An intro may be reused by any later trip passing by, so it is told from the place alone:
      // never this trip's plans, name or earlier stories. Curious facts and "more" are per session.
      const tripContext = kind !== "intro";
      const [{ data: previousData }, itinerary, { data: tripData }] = tripContext
        ? await Promise.all([
            supabase.from("guide_narrations").select("title, narration_text").eq("session_id", session.id).order("sequence_number", { ascending: true }),
            todaysPlan(supabase, session.trip_id, localDate),
            supabase.from("trips").select("name").eq("id", session.trip_id).maybeSingle(),
          ])
        : [{ data: null }, [] as string[], { data: null }];
      const previous = ((previousData ?? []) as Array<{ title: string; narration_text: string }>).map((row) => ({ title: row.title, text: row.narration_text }));

      let raw: string;
      try {
        const prompts = buildNarrationPrompts({
          kind,
          language: session.language,
          personality: session.personality,
          place: { name: place.name, category: place.category, sourceText },
          previous,
          itinerary,
          tripName: (tripData as { name?: string } | null)?.name ?? null,
        });
        raw = await runAiPrompt(prompts.system, prompts.user, { maxTokens: 1500 });
      } catch {
        await release();
        return fail("ai_unavailable", 503);
      }
      const parsed = parseNarration(raw);
      if (!parsed) {
        await release();
        return fail("ai_invalid", 502);
      }
      title = parsed.title;
      text = parsed.text;

      // Speech failing never loses the story: the group still gets the transcript.
      try {
        const audio = await synthesizeSpeech(text, { voice: session.voice, personality: session.personality, language: session.language });
        const path = `${session.id}/${narrationId}.mp3`;
        const { error: uploadError } = await admin.storage.from("guide-audio").upload(path, audio, { contentType: "audio/mpeg", upsert: false });
        if (uploadError) throw new Error(uploadError.message);
        audioPath = path;
        durationMs = mp3DurationMs(audio);
      } catch (error) {
        console.error("Guide speech failed:", error instanceof Error ? error.message : "unknown error");
      }
      // Text only (speech failed or not configured): it still ends, after its reading time.
      if (!audioPath || !durationMs) durationMs = readingTimeMs(text);
    }

    const { data: narration, error: publishError } = await admin.rpc("guide_publish_narration", {
      p_session_id: session.id,
      p_narration_id: narrationId,
      p_place_id: place.id,
      p_kind: kind,
      p_title: title,
      p_text: text,
      p_audio_path: audioPath,
      p_duration_ms: durationMs,
      p_requested_by: user.id,
      p_lead_ms: PLAYBACK_LEAD_MS,
    });
    if (publishError) {
      await release();
      return fail(publishError.message?.includes("guide_session_ended") ? "session_ended" : "publish_failed", publishError.message?.includes("guide_session_ended") ? 409 : 500);
    }
    return NextResponse.json({ narration, reused: Boolean(reused), audio: Boolean(audioPath) });
  } catch (error) {
    console.error("Guide narration failed:", error instanceof Error ? error.message : "unknown error");
    await release();
    return fail("narration_failed", 500);
  }
}
