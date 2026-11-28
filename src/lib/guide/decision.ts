import type { GuideIntensity, GuideMode } from "./types";

/**
 * When the guide speaks up on its own (S2, odd/tasks/tachao-guide.md). Pure, so the host's
 * device runs it on every GPS fix without network calls, and tests pin its rules.
 */

export type PlaceCandidate = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  /** 0..1, how worth telling the place is (from the size of its source article). */
  importance: number;
};

export type RankedPlace = PlaceCandidate & { distance: number };

export type GuidePosition = { lat: number; lon: number; accuracy: number; speed: number | null };

export type DecisionInput = {
  position: GuidePosition;
  candidates: PlaceCandidate[];
  narratedPlaceIds: ReadonlySet<string>;
  /** When the last narration of the session started (ms), null before the first one. */
  lastNarrationAt: number | null;
  now: number;
  intensity: GuideIntensity;
  mode: GuideMode;
  /** A narration is playing: the guide never talks over itself. */
  isPlaying: boolean;
  /** Titles of today's itinerary activities: the places the group planned to see weigh more. */
  itineraryNames: string[];
};

export type DecisionReason = "approaching" | "nothing_near" | "playing" | "too_soon" | "manual" | "inaccurate";

export type Decision = {
  /** The place the group is at (nearest within reach), told or not. */
  current: RankedPlace | null;
  /** The nearest place not told yet that is worth telling. */
  next: RankedPlace | null;
  /** The place to narrate now, or null. */
  narrate: RankedPlace | null;
  reason: DecisionReason;
};

type IntensityRules = { approachM: number; minIntervalMs: number; minImportance: number };

/** calm: few, important stories; lively: anything worth a story, more often. */
export const INTENSITY_RULES: Record<GuideIntensity, IntensityRules> = {
  calm: { approachM: 70, minIntervalMs: 6 * 60_000, minImportance: 0.45 },
  normal: { approachM: 100, minIntervalMs: 3 * 60_000, minImportance: 0.25 },
  lively: { approachM: 150, minIntervalMs: 90_000, minImportance: 0 },
};

/** A fix less precise than this could put the group at the wrong place. */
export const MAX_ACCURACY_M = 150;
/** The place the group is "at" is the nearest one within this distance. */
const CURRENT_PLACE_M = 250;
/** Seconds of travel ahead the guide looks: at bus speed it starts the story before passing by. */
const LOOKAHEAD_S = 25;
const MAX_APPROACH_M = 600;
const ITINERARY_BOOST = 0.4;

export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function normalize(value: string): string {
  return value.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}

function inItinerary(name: string, itinerary: string[]): boolean {
  const target = normalize(name);
  if (target.length < 4) return false;
  return itinerary.some((entry) => {
    const planned = normalize(entry);
    return planned.length >= 4 && (planned.includes(target) || target.includes(planned));
  });
}

export function approachDistance(intensity: GuideIntensity, speed: number | null): number {
  const base = INTENSITY_RULES[intensity].approachM;
  return Math.min(MAX_APPROACH_M, base + Math.max(0, speed ?? 0) * LOOKAHEAD_S);
}

export function decideNarration(input: DecisionInput): Decision {
  const { position, intensity, itineraryNames } = input;
  const rules = INTENSITY_RULES[intensity];
  const ranked: RankedPlace[] = input.candidates
    .map((candidate) => ({
      ...candidate,
      importance: Math.min(1, candidate.importance + (inItinerary(candidate.name, itineraryNames) ? ITINERARY_BOOST : 0)),
      distance: distanceMeters(position.lat, position.lon, candidate.latitude, candidate.longitude),
    }))
    .sort((a, b) => a.distance - b.distance);

  const current = ranked.find((place) => place.distance <= CURRENT_PLACE_M) ?? null;
  const worth = ranked.filter((place) => !input.narratedPlaceIds.has(place.id) && place.importance >= rules.minImportance);
  const next = worth[0] ?? null;
  const result = (reason: DecisionReason, narrate: RankedPlace | null = null): Decision => ({ current, next, narrate, reason });

  if (input.mode === "manual") return result("manual");
  if (position.accuracy > MAX_ACCURACY_M) return result("inaccurate");
  if (input.isPlaying) return result("playing");
  if (input.lastNarrationAt !== null && input.now - input.lastNarrationAt < rules.minIntervalMs) return result("too_soon");

  const approach = approachDistance(intensity, position.speed);
  const score = (place: RankedPlace) => place.importance * 0.7 + (1 - place.distance / approach) * 0.3;
  const best = worth
    .filter((place) => place.distance <= approach)
    .reduce<RankedPlace | null>((top, place) => (!top || score(place) > score(top) ? place : top), null);
  return best ? result("approaching", best) : result("nothing_near");
}

/** Wider lookups when moving fast, so the next places are known before reaching them. */
export function lookupRadius(speed: number | null): number {
  const s = Math.max(0, speed ?? 0);
  return s < 3 ? 600 : Math.min(5000, Math.round(600 + s * 100));
}

export type LastLookup = { lat: number; lon: number; at: number; radius: number };

const LOOKUP_MAX_AGE_MS = 3 * 60_000;

/** Asks for places again only after moving a quarter of the radius (150 m at least) or after 3 minutes. */
export function shouldRefreshPlaces(last: LastLookup | null, position: { lat: number; lon: number }, now: number): boolean {
  if (!last) return true;
  if (now - last.at >= LOOKUP_MAX_AGE_MS) return true;
  return distanceMeters(last.lat, last.lon, position.lat, position.lon) >= Math.max(150, last.radius / 4);
}
