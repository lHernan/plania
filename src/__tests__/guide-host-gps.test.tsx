// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/guide/client", () => ({
  fetchGuidePlaces: vi.fn(async () => ({ ok: true, data: [] })),
  heartbeat: vi.fn(async () => ({ ok: true, data: null })),
  requestNarration: vi.fn(async () => ({ ok: true, data: null })),
}));

import { heartbeat } from "@/lib/guide/client";
import { useGuideHost } from "@/hooks/use-guide-host";
import type { GuideSession } from "@/lib/guide/types";

type Watch = { ok: PositionCallback; fail: PositionErrorCallback };
const PERMISSION_DENIED = 1;
const POSITION_UNAVAILABLE = 2;
const TIMEOUT = 3;

let watches: Watch[] = [];
const clearWatch = vi.fn();

function fix(accuracy = 20) {
  return { coords: { latitude: 28.468, longitude: -16.251, accuracy, speed: null } } as unknown as GeolocationPosition;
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
