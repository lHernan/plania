import { NextResponse } from "next/server";
import { lookupRadius } from "@/lib/guide/decision";
import { searchNearbyPlaces } from "@/lib/guide/wikipedia";
import { getAuthClient, getServiceRoleSupabase } from "@/lib/supabase-server";

/**
 * Points of interest around the host (S2, S10, odd/tasks/tachao-guide.md). The position is used
 * for this one lookup and never stored; the places (public facts) go to the shared guide_places
 * cache so narrations can reference them. Only the host's device is the source of location.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCoordinate(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= max;
}

export async function POST(request: Request) {
  const supabase = getAuthClient(request);
  const { data: authData, error: authError } = await supabase.auth.getUser();
  const user = authData?.user;
  if (authError || !user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const sessionId = typeof body?.sessionId === "string" && UUID.test(body.sessionId) ? body.sessionId : null;
  if (!sessionId || !isCoordinate(body?.lat, 90) || !isCoordinate(body?.lon, 180)) {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }
  const speed = typeof body.speed === "number" && Number.isFinite(body.speed) ? body.speed : null;

  const { data: sessionData } = await supabase.from("guide_sessions").select("host_user_id, status, language").eq("id", sessionId).maybeSingle();
  const session = sessionData as { host_user_id: string; status: string; language: "es" | "en" } | null;
  if (!session) return NextResponse.json({ error: "session_not_found" }, { status: 404 });
  if (session.status === "ended") return NextResponse.json({ error: "session_ended" }, { status: 409 });
  if (session.host_user_id !== user.id) return NextResponse.json({ error: "not_host" }, { status: 403 });

  const radius = lookupRadius(speed);
  let found;
  try {
    found = await searchNearbyPlaces(session.language, body.lat, body.lon, radius);
  } catch (error) {
    console.error("Guide places lookup failed:", error instanceof Error ? error.message : "unknown error");
    return NextResponse.json({ error: "places_unavailable" }, { status: 502 });
  }
  if (found.length === 0) return NextResponse.json({ places: [], radius, attribution: "Wikipedia" });

  const importance = new Map(found.map((place) => [place.external_place_id, place.importance]));
  const { data: stored, error } = await getServiceRoleSupabase()
    .from("guide_places")
    .upsert(
      found.map((place) => ({
        external_place_id: place.external_place_id,
        name: place.name,
        latitude: place.latitude,
        longitude: place.longitude,
        category: place.category,
        description: place.description,
        source_url: place.source_url,
        fetched_at: new Date().toISOString(),
      })),
      { onConflict: "external_place_id" },
    )
    .select("id, external_place_id, name, latitude, longitude, category");
  if (error || !stored) return NextResponse.json({ error: "places_unavailable" }, { status: 502 });

  const places = (stored as Array<{ id: string; external_place_id: string; name: string; latitude: number; longitude: number; category: string | null }>).map(
    (place) => ({
      id: place.id,
      name: place.name,
      latitude: place.latitude,
      longitude: place.longitude,
      category: place.category,
      importance: importance.get(place.external_place_id) ?? 0,
    }),
  );
  return NextResponse.json({ places, radius, attribution: "Wikipedia" });
}
