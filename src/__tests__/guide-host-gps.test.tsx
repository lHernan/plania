// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/guide/client", () => ({
  fetchGuidePlaces: vi.fn(async () => ({ ok: true, data: [] })),
  heartbeat: vi.fn(async () => ({ ok: true, data: null })),
  requestNarration: vi.fn(async () => ({ ok: true, data: null })),
}));

import { fetchGuidePlaces, heartbeat, type NearbyGuidePlace } from "@/lib/guide/client";
import { useGuideHost } from "@/hooks/use-guide-host";
import type { GuideSession } from "@/lib/guide/types";

type Watch = { ok: PositionCallback; fail: PositionErrorCallback };
const PERMISSION_DENIED = 1;
const POSITION_UNAVAILABLE = 2;
const TIMEOUT = 3;

let watches: Watch[] = [];
const clearWatch = vi.fn();

function fix(accuracy = 20, latitude = 28.468) {
  return { coords: { latitude, longitude: -16.251, accuracy, speed: null } } as unknown as GeolocationPosition;
}
function failure(code: number) {
  return { code, PERMISSION_DENIED, POSITION_UNAVAILABLE, TIMEOUT, message: "" } as GeolocationPositionError;
}
const latest = () => watches[watches.length - 1];

const session = { id: "s1", status: "active", mode: "auto", intensity: "normal" } as unknown as GuideSession;

async function renderHost() {
  const rendered = renderHook(() =>
    useGuideHost({ session, isHost: true, locationConsent: true, narrations: [], playbackState: "idle", clockOffset: 0, itineraryNames: [] }),
  );
  // Fixes arrive after the watch has started (its "locating" state is set in a microtask).
  await act(async () => {});
  return rendered;
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("useGuideHost GPS", () => {
  beforeEach(() => {
    watches = [];
    clearWatch.mockReset();
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        watchPosition: (ok: PositionCallback, fail: PositionErrorCallback) => {
          watches.push({ ok, fail });
          return watches.length;
        },
        clearWatch,
      },
    });
    vi.mocked(heartbeat).mockClear();
  });
  afterEach(() => {
    cleanup();
    setVisibility("visible");
  });

  it("keeps the location while standing still, when no new fix arrives before the timeout", async () => {
    const { result } = await renderHost();
    await act(async () => latest().ok(fix()));
    expect(result.current.gps).toBe("ok");
    await act(async () => latest().fail(failure(TIMEOUT)));
    expect(result.current.gps).toBe("ok");
    // The group is never told the guide lost its location.
    const activities = vi.mocked(heartbeat).mock.calls.map((call) => call[1]?.activity).filter(Boolean);
    expect(activities).not.toContain("unavailable");
  });

  it("keeps the location through a passing signal loss", async () => {
    const { result } = await renderHost();
    await act(async () => latest().ok(fix(400)));
    expect(result.current.gps).toBe("inaccurate");
    await act(async () => latest().fail(failure(POSITION_UNAVAILABLE)));
    expect(result.current.gps).toBe("inaccurate");
  });

  it("still says the location is unavailable when no fix ever arrived, and denied when blocked", async () => {
    const { result } = await renderHost();
    await act(async () => latest().fail(failure(TIMEOUT)));
    expect(result.current.gps).toBe("unavailable");
    await act(async () => latest().fail(failure(PERMISSION_DENIED)));
    expect(result.current.gps).toBe("denied");
  });

  it("starts the GPS again when the app comes back to the foreground", async () => {
    const { result } = await renderHost();
    await act(async () => latest().ok(fix()));
    expect(watches).toHaveLength(1);
    await act(async () => setVisibility("hidden"));
    await act(async () => setVisibility("visible"));
    // Some phones stop delivering fixes to a watch started before the app went to the background.
    expect(clearWatch).toHaveBeenCalledWith(1);
    expect(watches).toHaveLength(2);
    await act(async () => latest().ok(fix()));
    expect(result.current.gps).toBe("ok");
  });
});

describe("useGuideHost places", () => {
  let fresh: { ok: PositionCallback; fail: PositionErrorCallback; options?: PositionOptions }[] = [];
  beforeEach(() => {
    watches = [];
    fresh = [];
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        watchPosition: (ok: PositionCallback, fail: PositionErrorCallback) => {
          watches.push({ ok, fail });
          return watches.length;
        },
        getCurrentPosition: (ok: PositionCallback, fail: PositionErrorCallback, options?: PositionOptions) => {
          fresh.push({ ok, fail, options });
        },
        clearWatch,
      },
    });
    vi.mocked(fetchGuidePlaces).mockReset();
    vi.mocked(fetchGuidePlaces).mockResolvedValue({ ok: true, data: [] });
  });

  const garachico: NearbyGuidePlace = { id: "p1", name: "Garachico", latitude: 28.4681, longitude: -16.251, category: null, importance: 0.6 };

  it("searches again at once on request, with a fresh fix, without moving or waiting", async () => {
    const { result } = await renderHost();
    await act(async () => latest().ok(fix()));
    expect(fetchGuidePlaces).toHaveBeenCalledTimes(1);
    expect(result.current.lookup.status).toBe("none");

    await act(async () => result.current.searchAgain());
    expect(fresh).toHaveLength(1);
    expect(fresh[0].options?.maximumAge).toBe(0);
    vi.mocked(fetchGuidePlaces).mockResolvedValueOnce({ ok: true, data: [garachico] });
    await act(async () => fresh[0].ok(fix()));
    expect(fetchGuidePlaces).toHaveBeenCalledTimes(2);
    expect(result.current.lookup).toMatchObject({ status: "found", count: 1, nearest: { name: "Garachico" } });
    expect(Math.round(result.current.lookup.nearest?.distance ?? -1)).toBe(11);
  });

  it("searches again from the last fix when a fresh one does not come, and says when the lookup failed", async () => {
    const { result } = await renderHost();
    await act(async () => latest().ok(fix()));
    vi.mocked(fetchGuidePlaces).mockResolvedValueOnce({ ok: false, error: "failed" });
    await act(async () => result.current.searchAgain());
    await act(async () => fresh[0].fail(failure(TIMEOUT)));
    expect(fetchGuidePlaces).toHaveBeenCalledTimes(2);
    expect(result.current.lookup.status).toBe("failed");
    expect(result.current.gps).toBe("ok");
  });
  afterEach(() => cleanup());

  it("keeps the places found when a new fix arrives while the lookup is still on its way", async () => {
    const place: NearbyGuidePlace = { id: "p1", name: "Garachico", latitude: 28.4681, longitude: -16.251, category: null, importance: 0.6 };
    let answer: (value: Awaited<ReturnType<typeof fetchGuidePlaces>>) => void = () => {};
    vi.mocked(fetchGuidePlaces).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = await renderHost();
    await act(async () => latest().ok(fix()));
    expect(fetchGuidePlaces).toHaveBeenCalledTimes(1);
    // Outdoors the GPS sends a fix every second or so; on mobile data the lookup takes longer.
    await act(async () => latest().ok(fix(20, 28.46801)));
    await act(async () => answer({ ok: true, data: [place] }));
    expect(result.current.decision?.next?.id).toBe("p1");
    expect(result.current.searching).toBe(false);
  });
});
