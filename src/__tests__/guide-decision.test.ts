import { describe, expect, it } from "vitest";
import { decideNarration, distanceMeters, lookupRadius, shouldRefreshPlaces, type DecisionInput, type PlaceCandidate } from "@/lib/guide/decision";

// Synthetic points around an arbitrary origin: these are geometry fixtures, not tourist data.
const origin = { lat: 40, lon: -3 };
/** A point `north` metres north and `east` metres east of the origin. */
function at(north: number, east: number) {
  const lat = origin.lat + north / 111_320;
  const lon = origin.lon + east / (111_320 * Math.cos((origin.lat * Math.PI) / 180));
  return { lat, lon };
}
function place(id: string, north: number, east: number, importance = 0.5): PlaceCandidate {
  const p = at(north, east);
  return { id, name: `Place ${id}`, latitude: p.lat, longitude: p.lon, importance };
}

const NOW = 1_000_000_000;
function input(overrides: Partial<DecisionInput> = {}): DecisionInput {
  return {
    position: { lat: origin.lat, lon: origin.lon, accuracy: 10, speed: 1.2 },
    candidates: [place("a", 50, 0), place("b", 400, 0)],
    narratedPlaceIds: new Set(),
    lastNarrationAt: null,
    now: NOW,
    intensity: "normal",
    mode: "auto",
    isPlaying: false,
    itineraryNames: [],
    ...overrides,
  };
}

describe("distanceMeters", () => {
  it("measures great-circle distance in metres", () => {
    const p = at(1000, 0);
    expect(distanceMeters(origin.lat, origin.lon, p.lat, p.lon)).toBeCloseTo(1000, -1);
  });
});

describe("decideNarration", () => {
  it("narrates an important unnarrated place the group is approaching", () => {
    const d = decideNarration(input());
    expect(d.narrate?.id).toBe("a");
    expect(d.current?.id).toBe("a");
    expect(d.reason).toBe("approaching");
  });

  it("never repeats a place already narrated and points to the next one", () => {
    const d = decideNarration(input({ narratedPlaceIds: new Set(["a"]) }));
    expect(d.narrate).toBeNull();
    expect(d.next?.id).toBe("b");
    expect(d.next?.distance).toBeCloseTo(400, -1);
  });

  it("keeps quiet while a narration plays and until the minimum interval passed", () => {
    expect(decideNarration(input({ isPlaying: true })).reason).toBe("playing");
    expect(decideNarration(input({ lastNarrationAt: NOW - 60_000 })).reason).toBe("too_soon");
    expect(decideNarration(input({ lastNarrationAt: NOW - 4 * 60_000 })).narrate?.id).toBe("a");
  });

  it("does not narrate on its own in manual mode, but still reports places", () => {
    const d = decideNarration(input({ mode: "manual" }));
    expect(d.narrate).toBeNull();
    expect(d.reason).toBe("manual");
    expect(d.current?.id).toBe("a");
  });

  it("waits for a precise location", () => {
    const d = decideNarration(input({ position: { lat: origin.lat, lon: origin.lon, accuracy: 400, speed: null } }));
    expect(d.narrate).toBeNull();
    expect(d.reason).toBe("inaccurate");
  });

  it("skips minor places when calm and narrates them when lively", () => {
    const minor = input({ candidates: [place("m", 60, 0, 0.1)] });
    expect(decideNarration({ ...minor, intensity: "calm" }).narrate).toBeNull();
    expect(decideNarration({ ...minor, intensity: "lively" }).narrate?.id).toBe("m");
  });

  it("prefers the more important of two close places", () => {
    const d = decideNarration(input({ candidates: [place("small", 30, 0, 0.3), place("big", 80, 0, 0.95)] }));
    expect(d.narrate?.id).toBe("big");
  });

  it("looks further ahead at higher speed, as on a bus", () => {
    const far = input({ candidates: [place("far", 350, 0, 0.8)] });
    expect(decideNarration(far).narrate).toBeNull();
    const onBus = decideNarration({ ...far, position: { ...far.position, speed: 12 } });
    expect(onBus.narrate?.id).toBe("far");
  });

  it("boosts places from today's itinerary", () => {
    const d = decideNarration(input({
      candidates: [place("x", 40, 0, 0.5), place("y", 90, 0, 0.3)],
      itineraryNames: ["Visit place Y in the morning"],
    }));
    expect(d.narrate?.id).toBe("y");
  });
});

describe("place lookups", () => {
  it("refreshes after moving or after a while, not on every GPS fix", () => {
    const here = { lat: origin.lat, lon: origin.lon };
    expect(shouldRefreshPlaces(null, here, NOW)).toBe(true);
    const last = { ...here, at: NOW, radius: 600 };
    expect(shouldRefreshPlaces(last, at(30, 0), NOW + 10_000)).toBe(false);
    expect(shouldRefreshPlaces(last, at(250, 0), NOW + 10_000)).toBe(true);
    expect(shouldRefreshPlaces(last, at(30, 0), NOW + 4 * 60_000)).toBe(true);
  });

  it("widens the search radius with speed", () => {
    expect(lookupRadius(1)).toBe(600);
    expect(lookupRadius(15)).toBeGreaterThan(1500);
    expect(lookupRadius(null)).toBe(600);
  });
});
