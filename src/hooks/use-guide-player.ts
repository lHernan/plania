"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { audioUrl } from "@/lib/guide/client";
import { needsSeek, playbackAt, type Playback, type PlaybackSession } from "@/lib/guide/sync";
import type { GuideNarration } from "@/lib/guide/types";

/**
 * Plays the shared narration in step with everybody (S5): every tick it computes where the
 * group is from the session clock and seeks when the device drifted. Browsers only play audio
 * after a tap, so `listening` starts from a user gesture ("Join and listen"). A member may
 * replay a narration from the start on their own device (`replay`), then return to live.
 */

const TICK_MS = 500;

export type PlayerIssue = "blocked" | "audio_failed" | null;

export function useGuidePlayer(options: {
  session: PlaybackSession | null;
  narration: GuideNarration | null;
  clockOffset: number;
  listening: boolean;
  /** Lock screen, notification or headphone pause/stop: the device stops listening. */
  onSystemPause?: () => void;
  /** Lock screen, notification or headphone play: the device listens again, back in step. */
  onSystemPlay?: () => void;
}) {
  const { session, narration, clockOffset, listening } = options;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urls = useRef(new Map<string, string>());
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [issue, setIssue] = useState<PlayerIssue>(null);
  const [replayId, setReplayId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [mediaDurationMs, setMediaDurationMs] = useState<number | null>(null);

  /** One element for the whole session, created on first use (never during render). */
  const getAudio = useCallback(() => {
    if (!audioRef.current && typeof Audio !== "undefined") {
      audioRef.current = new Audio();
      audioRef.current.preload = "auto";
    }
    return audioRef.current;
  }, []);

  const durationMs = narration?.duration_ms ?? mediaDurationMs;
  const playback: Playback = session ? playbackAt(session, durationMs, now + clockOffset) : { state: "idle", positionMs: 0, startsInMs: 0 };
  // A replay belongs to one run of one narration: a restart for the group ends it.
  const runKey = narration ? `${narration.id}@${session?.playback_started_at ?? ""}` : null;
  const replaying = Boolean(replayId && replayId === runKey);

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(interval);
  }, []);

  // Load the current narration's file (signed links are cached per file).
  const path = narration?.audio_path ?? null;
  useEffect(() => {
    const audio = getAudio();
    if (!audio) return;
    let cancelled = false;
    // The previous file's length never applies to the next narration.
    queueMicrotask(() => setMediaDurationMs(null));
    if (!path) {
      audio.pause();
      audio.removeAttribute("src");
      return;
    }
    void (async () => {
      const url = urls.current.get(path) ?? (await audioUrl(path));
      if (cancelled) return;
      if (!url) {
        setIssue("audio_failed");
        return;
      }
      urls.current.set(path, url);
      audio.src = url;
      audio.load();
      setLoadedPath(path);
      setIssue(null);
    })();
    return () => {
      cancelled = true;
    };
  }, [path, getAudio]);

  useEffect(() => {
    const audio = getAudio();
    if (!audio) return;
    const onMeta = () => setMediaDurationMs(Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : null);
    const onError = () => setIssue("audio_failed");
    const onEnded = () => setReplayId(null);
    audio.addEventListener("loadedmetadata", onMeta);
    audio.addEventListener("error", onError);
    audio.addEventListener("ended", onEnded);
    return () => {
      audio.removeEventListener("loadedmetadata", onMeta);
      audio.removeEventListener("error", onError);
      audio.removeEventListener("ended", onEnded);
    };
  }, [getAudio]);

  // Keep the element in step with the shared clock (or with a local replay).
  const ready = Boolean(path && loadedPath === path);
  useEffect(() => {
    const audio = getAudio();
    if (!audio || !ready) return;
    const play = () => {
      audio.play().then(() => setIssue(null)).catch(() => setIssue("blocked"));
    };
    if (!listening) {
      audio.pause();
      return;
    }
    if (replaying) {
      // The host's pause stops everyone, including a member replaying on their own.
      if (playback.state === "paused") audio.pause();
      else if (audio.paused) play();
      return;
    }
    if (playback.state === "playing") {
      if (needsSeek(audio.currentTime * 1000, playback.positionMs)) audio.currentTime = playback.positionMs / 1000;
      if (audio.paused) play();
    } else {
      if (!audio.paused) audio.pause();
      if (playback.state === "paused" && needsSeek(audio.currentTime * 1000, playback.positionMs)) audio.currentTime = playback.positionMs / 1000;
      if (playback.state === "waiting" && audio.currentTime !== 0) audio.currentTime = 0;
    }
  }, [ready, listening, replaying, playback.state, playback.positionMs, getAudio]);

  // Lock screen and headphone controls show what is playing.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !narration) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: narration.title, artist: "Tachao Guide" });
    } catch {
      // MediaMetadata unavailable: nothing to show.
    }
  }, [narration]);

  // Without handlers the system pauses the element itself and the next sync tick plays it again,
  // so the lock screen's pause would never stick. With them, it goes through `listening`.
  const systemPause = useRef(options.onSystemPause);
  const systemPlay = useRef(options.onSystemPlay);
  useEffect(() => {
    systemPause.current = options.onSystemPause;
    systemPlay.current = options.onSystemPlay;
  });
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const media = navigator.mediaSession;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ["pause", () => systemPause.current?.()],
      ["stop", () => systemPause.current?.()],
      ["play", () => systemPlay.current?.()],
    ];
    for (const [action, handler] of handlers) {
      try {
        media.setActionHandler(action, handler);
      } catch {
        // Action not supported by this browser.
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          media.setActionHandler(action, null);
        } catch {
          // Action not supported by this browser.
        }
      }
    };
  }, []);

  useEffect(() => () => {
    audioRef.current?.pause();
  }, []);

  const replay = useCallback(() => {
    const audio = getAudio();
    if (!audio || !runKey) return;
    setReplayId(runKey);
    audio.currentTime = 0;
    audio.play().catch(() => setIssue("blocked"));
  }, [runKey, getAudio]);

  const backToLive = useCallback(() => setReplayId(null), []);

  /** Called from a tap: lets the browser play audio from now on. */
  const unlock = useCallback(() => {
    const audio = getAudio();
    if (!audio) return;
    audio.play().then(() => {
      if (playback.state !== "playing") audio.pause();
      setIssue(null);
    }).catch(() => undefined);
  }, [playback.state, getAudio]);

  return { playback, durationMs, issue, replaying, replay, backToLive, unlock, now };
}
