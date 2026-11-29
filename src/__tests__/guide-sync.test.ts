import { describe, expect, it } from "vitest";
import { readingTimeMs } from "@/lib/guide/narration";
import { estimateClockOffset, guideStatus, hostMainAction, needsSeek, playbackAt, type PlaybackSession } from "@/lib/guide/sync";

const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function session(overrides: Partial<PlaybackSession> = {}): PlaybackSession {
  return {
    status: "active",
    current_narration_id: "n1",
    playback_started_at: new Date(T0).toISOString(),
    paused_position_ms: null,
    host_activity: "listening",
    ...overrides,
  };
}

describe("hostMainAction", () => {
  const at = (s: PlaybackSession, elapsedMs: number) => playbackAt(s, 30_000, T0 + elapsedMs);

  it("pauses a story that is playing and resumes a paused one", () => {
    expect(hostMainAction(session(), at(session(), 10_000), 30_000)).toBe("pause");
    const paused = session({ status: "paused", paused_position_ms: 12_000 });
    expect(hostMainAction(paused, at(paused, 50_000), 30_000)).toBe("resume");
  });

  it("plays a finished story again from the start, also when it was paused after its end", () => {
    expect(hostMainAction(session(), at(session(), 31_000), 30_000)).toBe("restart");
    const pausedAfterEnd = session({ status: "paused", paused_position_ms: 45_000 });
    expect(hostMainAction(pausedAfterEnd, at(pausedAfterEnd, 50_000), 30_000)).toBe("restart");
  });

  it("keeps pause and resume when there is no story yet", () => {
    const empty = session({ current_narration_id: null, playback_started_at: null });
    expect(hostMainAction(empty, at(empty, 0), null)).toBe("pause");
    expect(hostMainAction({ ...empty, status: "paused" }, at({ ...empty, status: "paused" }, 0), null)).toBe("resume");
  });
});

describe("estimateClockOffset", () => {
  it("measures how far the device clock is from the server, trusting the fastest round trip", () => {
    // Device is 5 s behind the server. Sample 2 had a slow, lopsided round trip.
    const samples = [
      { sentAt: 1000, serverTime: 6050, receivedAt: 1100 },
      { sentAt: 2000, serverTime: 7900, receivedAt: 3000 },
      { sentAt: 4000, serverTime: 9020, receivedAt: 4040 },
    ];
    expect(estimateClockOffset(samples)).toBe(5000);
    expect(estimateClockOffset([])).toBe(0);
  });
});

describe("playbackAt", () => {
  it("waits before second 0, plays in step after it and finishes at the end", () => {
    expect(playbackAt(session(), 30_000, T0 - 1500)).toEqual({ state: "waiting", positionMs: 0, startsInMs: 1500 });
    expect(playbackAt(session(), 30_000, T0 + 12_345)).toEqual({ state: "playing", positionMs: 12_345, startsInMs: 0 });
    expect(playbackAt(session(), 30_000, T0 + 31_000).state).toBe("finished");
  });

  it("holds the paused position", () => {
    expect(playbackAt(session({ status: "paused", paused_position_ms: 8000 }), 30_000, T0 + 99_000)).toEqual({ state: "paused", positionMs: 8000, startsInMs: 0 });
  });

  it("is idle without a current narration, and keeps playing when the length is unknown", () => {
    expect(playbackAt(session({ current_narration_id: null }), 30_000, T0).state).toBe("idle");
    expect(playbackAt(session(), null, T0 + 600_000).state).toBe("playing");
  });
});

describe("text-only narrations", () => {
  it("end after their reading time, so the status and the automatic guide move on", () => {
    const duration = readingTimeMs("word ".repeat(100));
    expect(duration).toBe(40_000);
    const after = playbackAt(session(), duration, T0 + 41_000);
    expect(after.state).toBe("finished");
    expect(guideStatus(session(), after.state)).toBe("listening");
  });
});

describe("needsSeek", () => {
  it("corrects drift beyond the tolerance only", () => {
    expect(needsSeek(10_000, 10_200)).toBe(false);
    expect(needsSeek(10_000, 10_600)).toBe(true);
  });
});

describe("guideStatus", () => {
  it("shows paused, narrating, searching or listening", () => {
    expect(guideStatus(session({ status: "paused" }), "playing")).toBe("paused");
    expect(guideStatus(session(), "playing")).toBe("narrating");
    expect(guideStatus(session(), "waiting")).toBe("narrating");
    expect(guideStatus(session({ host_activity: "searching" }), "finished")).toBe("searching");
    expect(guideStatus(session({ host_activity: "listening" }), "idle")).toBe("listening");
    expect(guideStatus(session({ host_activity: "unavailable" }), "idle")).toBe("unavailable");
  });
});

describe("several members on one session", () => {
  it("every device plays the same second of the same narration despite different clocks and latencies", () => {
    const serverNow = T0 + 20_000;
    // Each member has its own clock error and network delay; each measures its own offset.
    const members = [
      { clockError: 0, latency: 30 },
      { clockError: -7_400, latency: 220 },
      { clockError: 3_100, latency: 90 },
      { clockError: 120_000, latency: 600 },
    ];
    const positions = members.map(({ clockError, latency }) => {
      const sentAt = serverNow - latency + clockError;
      const offset = estimateClockOffset([{ sentAt, serverTime: serverNow, receivedAt: sentAt + 2 * latency }]);
      const deviceNow = serverNow + clockError;
      return playbackAt(session(), 60_000, deviceNow + offset).positionMs;
    });
    for (const position of positions) expect(Math.abs(position - 20_000)).toBeLessThanOrEqual(5);
  });

  it("a member joining late lands on the current second, and a pause stops everyone at the same one", () => {
    const shared = session();
    const early = playbackAt(shared, 60_000, T0 + 40_000);
    const late = playbackAt(shared, 60_000, T0 + 40_000);
    expect(late).toEqual(early);
    const paused = session({ status: "paused", paused_position_ms: 40_000 });
    expect(playbackAt(paused, 60_000, T0 + 41_000).positionMs).toBe(40_000);
    expect(playbackAt(paused, 60_000, T0 + 90_000).positionMs).toBe(40_000);
  });
});
