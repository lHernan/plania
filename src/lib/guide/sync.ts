import type { GuideSession } from "./types";

/**
 * Shared playback (S5, odd/tasks/tachao-guide.md). The session holds one clock:
 * playback_started_at is the server time at which second 0 of the current narration plays.
 * Each device measures its offset to the server clock and derives the same position from it, so
 * late joiners and reconnections land on the right second without any message between devices.
 */

export type PlaybackSession = Pick<GuideSession, "status" | "current_narration_id" | "playback_started_at" | "paused_position_ms" | "host_activity">;

export type ClockSample = { sentAt: number; serverTime: number; receivedAt: number };

export type PlaybackState = "idle" | "waiting" | "playing" | "paused" | "finished";
export type Playback = { state: PlaybackState; positionMs: number; startsInMs: number };

/** Drift a device may have before it seeks back into step. */
export const SYNC_TOLERANCE_MS = 350;

/**
 * Server minus device time. The sample with the shortest round trip is the most precise: its
 * server timestamp sits closest to the middle of the request.
 */
export function estimateClockOffset(samples: ClockSample[]): number {
  if (samples.length === 0) return 0;
  const best = samples.reduce((a, b) => (b.receivedAt - b.sentAt < a.receivedAt - a.sentAt ? b : a));
  return Math.round(best.serverTime - (best.sentAt + best.receivedAt) / 2);
}

/** Where the shared narration is at server time `serverNow`. */
export function playbackAt(session: PlaybackSession, durationMs: number | null, serverNow: number): Playback {
  if (!session.current_narration_id || !session.playback_started_at) return { state: "idle", positionMs: 0, startsInMs: 0 };
  if (session.status === "paused") return { state: "paused", positionMs: session.paused_position_ms ?? 0, startsInMs: 0 };
  const elapsed = serverNow - Date.parse(session.playback_started_at);
  if (elapsed < 0) return { state: "waiting", positionMs: 0, startsInMs: -elapsed };
  if (durationMs !== null && elapsed >= durationMs) return { state: "finished", positionMs: durationMs, startsInMs: 0 };
  return { state: "playing", positionMs: elapsed, startsInMs: 0 };
}

export function needsSeek(currentMs: number, targetMs: number, tolerance = SYNC_TOLERANCE_MS): boolean {
  return Math.abs(currentMs - targetMs) > tolerance;
}

export type MainAction = "pause" | "resume" | "restart";

/**
 * The host's big button. A finished story (or one paused after its end) plays again from the
 * start for everyone; resuming it would land past the end and stay silent.
 */
export function hostMainAction(session: PlaybackSession, playback: Playback, durationMs: number | null): MainAction {
  const pastEnd = durationMs !== null && (session.paused_position_ms ?? 0) >= durationMs;
  if (session.current_narration_id && (playback.state === "finished" || (session.status === "paused" && pastEnd))) return "restart";
  return session.status === "paused" ? "resume" : "pause";
}

export type GuideStatus = "paused" | "narrating" | "searching" | "listening" | "locating" | "unavailable";

/** The state shown to everyone: the session first, then what the host's device is doing. */
export function guideStatus(session: PlaybackSession, playback: PlaybackState): GuideStatus {
  if (session.status === "paused") return "paused";
  if (playback === "playing" || playback === "waiting") return "narrating";
  return session.host_activity;
}
