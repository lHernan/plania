"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchGuidePlaces, heartbeat, requestNarration, type HostState, type NearbyGuidePlace } from "@/lib/guide/client";
import { decideNarration, distanceMeters, lookupRadius, MAX_ACCURACY_M, shouldRefreshPlaces, type Decision, type GuidePosition, type LastLookup } from "@/lib/guide/decision";
import type { PlaybackState } from "@/lib/guide/sync";
import type { GuideNarration, GuideSession } from "@/lib/guide/types";

/**
 * The host's device is the only source of location (S2, S5, S8, S10). It watches the GPS while
 * the guide screen is open, looks places up only after moving or every few minutes, decides when
 * a story is worth telling, and shares the place names (never coordinates) through heartbeats.
 * Browsers stop the GPS when the screen locks or the app goes to the background: there is no
 * background location in a web app, so the host can keep the screen awake instead.
 */

const HEARTBEAT_MS = 30_000;
/** After a failed automatic request the guide waits before trying again. */
const RETRY_AFTER_MS = 60_000;

export type GpsStatus = "off" | "locating" | "ok" | "inaccurate" | "denied" | "unavailable";

type WakeLockSentinelLike = { release: () => Promise<void> };
type BatteryLike = { level: number; charging: boolean; addEventListener: (type: string, cb: () => void) => void; removeEventListener: (type: string, cb: () => void) => void };

export function useGuideHost(options: {
  session: GuideSession | null;
  isHost: boolean;
  /** The member agreed to share their location for the guide on this device. */
  locationConsent: boolean;
  narrations: GuideNarration[];
  playbackState: PlaybackState;
  clockOffset: number;
  itineraryNames: string[];
}) {
  const { session, isHost, locationConsent, narrations, playbackState, clockOffset, itineraryNames } = options;
  const active = Boolean(session && isHost && locationConsent && session.status !== "ended");
  const [gps, setGps] = useState<GpsStatus>("off");
  const [position, setPosition] = useState<GuidePosition | null>(null);
  const [places, setPlaces] = useState<NearbyGuidePlace[]>([]);
  const [searching, setSearching] = useState(false);
  const [keepAwake, setKeepAwake] = useState(false);
  const [lowBattery, setLowBattery] = useState(false);
  /** The time decisions use, moved by every fix and every few seconds (so "too soon" expires while standing). */
  const [now, setNow] = useState(() => Date.now());
  const lastLookup = useRef<LastLookup | null>(null);
  const lookupOwner = useRef<string | null>(null);
  /** What the last places lookup ended with, shown to the host. */
  const [lookupOutcome, setLookupOutcome] = useState<"idle" | "found" | "none" | "failed">("idle");
  const hasFix = useRef(false);
  const restartWatch = useRef<(() => void) | null>(null);
  /** Places the server refused to narrate (already told, no facts): never asked again. */
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set());
  const requesting = useRef(false);
  const retryAt = useRef(0);
  const lastSent = useRef<string>("");
  const sessionId = session?.id ?? null;

  const applyFix = useCallback((fix: GeolocationPosition) => {
    const next: GuidePosition = {
      lat: fix.coords.latitude,
      lon: fix.coords.longitude,
      accuracy: fix.coords.accuracy,
      speed: typeof fix.coords.speed === "number" && Number.isFinite(fix.coords.speed) ? fix.coords.speed : null,
    };
    hasFix.current = true;
    setPosition(next);
    setNow(Date.now());
    setGps(next.accuracy > MAX_ACCURACY_M ? "inaccurate" : "ok");
  }, []);

  // GPS while the host has the guide open.
  useEffect(() => {
    if (!active) return;
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      queueMicrotask(() => setGps("unavailable"));
      return;
    }
    queueMicrotask(() => setGps("locating"));
    hasFix.current = false;
    const start = () => navigator.geolocation.watchPosition(
      applyFix,
      (error) => {
        if (error.code === error.PERMISSION_DENIED) setGps("denied");
        // A timeout or a passing signal loss keeps the last fix: the watch goes on, and standing
        // still for a while (no new fix before the timeout) is not losing the location.
        else if (!hasFix.current) setGps("unavailable");
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 },
    );
    let watch = start();
    // Some phones stop delivering fixes to a watch started before the app went to the background.
    restartWatch.current = () => {
      navigator.geolocation.clearWatch(watch);
      watch = start();
    };
    const restartWhenVisible = () => {
      if (document.visibilityState === "visible") restartWatch.current?.();
    };
    document.addEventListener("visibilitychange", restartWhenVisible);
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    return () => {
      document.removeEventListener("visibilitychange", restartWhenVisible);
      restartWatch.current = null;
      navigator.geolocation.clearWatch(watch);
      clearInterval(tick);
    };
  }, [active, applyFix]);

  /**
   * The host asks again (S1, odd/tasks/guide-place-sources.md): a fresh fix and a places lookup
   * right away, whatever the last one was. Without a fresh fix it looks again from the last one.
   */
  const searchAgain = useCallback(() => {
    if (!active || typeof navigator === "undefined" || !navigator.geolocation) return;
    lastLookup.current = null;
    restartWatch.current?.();
    navigator.geolocation.getCurrentPosition(
      applyFix,
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setGps("denied");
          return;
        }
        if (!hasFix.current) setGps("unavailable");
        setPosition((current) => (current ? { ...current } : current));
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 },
    );
  }, [active, applyFix]);

  // The session lookups belong to: an answer for an earlier session (or after stopping) is dropped.
  useEffect(() => {
    lookupOwner.current = active ? sessionId : null;
  }, [active, sessionId]);

  // Places around the host, only after moving or every few minutes.
  useEffect(() => {
    if (!active || !sessionId || !position || position.accuracy > MAX_ACCURACY_M * 2) return;
    const now = Date.now();
    if (!shouldRefreshPlaces(lastLookup.current, position, now)) return;
    const radius = lookupRadius(position.speed);
    lastLookup.current = { lat: position.lat, lon: position.lon, at: now, radius };
    queueMicrotask(() => setSearching(true));
    // A newer fix never discards this answer: outdoors the GPS sends one every second or so, and
    // on mobile data the lookup takes longer than that, so the places would never arrive.
    void fetchGuidePlaces(sessionId, position).then((result) => {
      if (lookupOwner.current !== sessionId) return;
      setSearching(false);
      if (result.ok) {
        setPlaces(result.data);
        setLookupOutcome(result.data.length > 0 ? "found" : "none");
        return;
      }
      setLookupOutcome("failed");
      // A failed lookup is tried again on the next fix after a short while.
      if (lastLookup.current) lastLookup.current = { ...lastLookup.current, at: now - 2 * 60_000 };
    });
  }, [active, sessionId, position]);

  const narratedPlaceIds = useMemo(() => {
    const ids = new Set(narrations.filter((n) => n.kind === "intro" && n.place_id).map((n) => n.place_id as string));
    skipped.forEach((id) => ids.add(id));
    return ids;
  }, [narrations, skipped]);
  const lastNarrationAt = narrations.length ? Date.parse(narrations[narrations.length - 1].created_at) - clockOffset : null;

  const decision: Decision | null = useMemo(() => {
    if (!session || !position) return null;
    return decideNarration({
      position,
      candidates: places,
      narratedPlaceIds,
      lastNarrationAt,
      now,
      intensity: session.intensity,
      mode: session.status === "paused" ? "manual" : session.mode,
      isPlaying: playbackState === "playing" || playbackState === "waiting",
      itineraryNames,
    });
  }, [session, position, places, narratedPlaceIds, lastNarrationAt, now, playbackState, itineraryNames]);

  // Tell the group a story when the decision says so (one request at a time).
  useEffect(() => {
    const place = decision?.narrate;
    if (!active || !sessionId || !place || requesting.current || Date.now() < retryAt.current) return;
    requesting.current = true;
    void requestNarration(sessionId, "intro", place.id).then((result) => {
      requesting.current = false;
      // Until the new narration arrives through realtime, do not ask again.
      if (result.ok) {
        retryAt.current = Date.now() + 10_000;
        return;
      }
      if (result.error === "already_narrated" || result.error === "no_facts") setSkipped((previous) => new Set(previous).add(place.id));
      retryAt.current = Date.now() + RETRY_AFTER_MS;
    });
  }, [active, sessionId, decision?.narrate]);

  // Heartbeat: right away when what the host sees changes, otherwise every 30 s.
  const hostState: HostState = useMemo(() => ({
    activity: gps === "denied" || gps === "unavailable" ? "unavailable" : !position ? "locating" : searching ? "searching" : "listening",
    currentPlaceId: decision?.current?.id ?? null,
    nextPlaceId: decision?.next?.id ?? null,
    // Rounded to 10 m so walking does not rewrite the session on every step.
    nextDistanceM: decision?.next ? Math.round(decision.next.distance / 10) * 10 : null,
  }), [gps, position, searching, decision]);

  useEffect(() => {
    if (!sessionId || !isHost || session?.status === "ended") return;
    const key = JSON.stringify(hostState);
    if (key !== lastSent.current) {
      lastSent.current = key;
      void heartbeat(sessionId, locationConsent ? hostState : { activity: "unavailable", currentPlaceId: null, nextPlaceId: null, nextDistanceM: null });
    }
  }, [sessionId, isHost, session?.status, hostState, locationConsent]);

  useEffect(() => {
    if (!sessionId || !isHost) return;
    const interval = setInterval(() => void heartbeat(sessionId), HEARTBEAT_MS);
    return () => clearInterval(interval);
  }, [sessionId, isHost]);

  // Keep the screen on, so the GPS keeps running while walking (released when hidden; taken again on return).
  useEffect(() => {
    if (!keepAwake || !active) return;
    const wakeLock = (navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> } }).wakeLock;
    if (!wakeLock) return;
    let sentinel: WakeLockSentinelLike | null = null;
    const acquire = () => {
      if (document.visibilityState === "visible") void wakeLock.request("screen").then((s) => { sentinel = s; }).catch(() => undefined);
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      document.removeEventListener("visibilitychange", acquire);
      void sentinel?.release().catch(() => undefined);
    };
  }, [keepAwake, active]);

  // Low battery hint (where the browser tells it).
  useEffect(() => {
    if (!active) return;
    const getBattery = (navigator as Navigator & { getBattery?: () => Promise<BatteryLike> }).getBattery;
    if (!getBattery) return;
    let battery: BatteryLike | null = null;
    const update = () => setLowBattery(Boolean(battery && battery.level <= 0.15 && !battery.charging));
    void getBattery.call(navigator).then((b) => {
      battery = b;
      update();
      b.addEventListener("levelchange", update);
      b.addEventListener("chargingchange", update);
    }).catch(() => undefined);
    return () => {
      battery?.removeEventListener("levelchange", update);
      battery?.removeEventListener("chargingchange", update);
    };
  }, [active]);

  const wakeLockSupported = typeof navigator !== "undefined" && "wakeLock" in navigator;
  const toggleKeepAwake = useCallback(() => setKeepAwake((value) => !value), []);

  const lookup = useMemo(() => {
    const nearest = position
      ? places
          .map((place) => ({ name: place.name, distance: distanceMeters(position.lat, position.lon, place.latitude, place.longitude) }))
          .reduce<{ name: string; distance: number } | null>((best, place) => (!best || place.distance < best.distance ? place : best), null)
      : null;
    return { status: searching ? "searching" as const : lookupOutcome, count: places.length, nearest };
  }, [position, places, searching, lookupOutcome]);

  return { gps: active ? gps : "off", position, decision, searching, lookup, searchAgain, keepAwake, toggleKeepAwake, wakeLockSupported, lowBattery };
}
