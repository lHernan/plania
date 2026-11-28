"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { heartbeat, loadLiveSession, sampleServerClock } from "@/lib/guide/client";
import { estimateClockOffset, type ClockSample } from "@/lib/guide/sync";
import type { GuideNarration, GuideParticipant, GuidePlace, GuideSession } from "@/lib/guide/types";
import { supabase } from "@/lib/supabase";
import { useOfflineStore } from "@/store/use-offline-store";

/**
 * The trip's live guide as every member sees it (S5, odd/tasks/tachao-guide.md). The database is
 * the truth: every realtime change, reconnection, return to the tab or network recovery reloads
 * it, so a member who lost the connection always comes back to the current state. Who is online
 * and listening travels through Realtime presence.
 */

const RELOAD_DEBOUNCE_MS = 200;
const HEARTBEAT_MS = 30_000;
const CLOCK_RESYNC_MS = 5 * 60_000;
/** A host not seen for this long can be replaced (same window as guide_take_over). */
export const HOST_STALE_MS = 90_000;

type ChannelLike = {
  on: (...args: unknown[]) => ChannelLike;
  subscribe: (onStatus?: (status: string) => void) => ChannelLike;
  track?: (payload: Record<string, unknown>) => Promise<unknown>;
  presenceState?: () => Record<string, Array<Record<string, unknown>>>;
};
type RealtimeClient = { channel?: (name: string, options?: unknown) => ChannelLike; removeChannel?: (channel: ChannelLike) => unknown };

export type GuideLoad =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; session: GuideSession | null; narrations: GuideNarration[]; participants: GuideParticipant[] };

export type PresenceEntry = { userId: string; listening: boolean };

async function measureClock(): Promise<number | null> {
  const samples: ClockSample[] = [];
  for (let i = 0; i < 3; i++) {
    const sample = await sampleServerClock();
    if (sample) samples.push(sample);
  }
  return samples.length ? estimateClockOffset(samples) : null;
}

export function useGuideSession(tripId: string, userId: string, enabled: boolean) {
  const isOnline = useOfflineStore((state) => state.isOnline);
  const [load, setLoad] = useState<GuideLoad>({ status: "loading" });
  const [clockOffset, setClockOffset] = useState(0);
  const [presence, setPresence] = useState<PresenceEntry[]>([]);
  const [places, setPlaces] = useState<Record<string, Pick<GuidePlace, "id" | "name" | "category">>>({});
  const [listening, setListening] = useState(false);
  const presenceChannel = useRef<ChannelLike | null>(null);

  const reload = useCallback(async () => {
    if (!tripId) return;
    const result = await loadLiveSession(tripId);
    setLoad(result.ok ? { status: "ready", ...result.data } : (previous) => (previous.status === "ready" ? previous : { status: "error" }));
  }, [tripId]);

  // First load, realtime, and catch-up on every (re)subscription.
  useEffect(() => {
    if (!enabled || !tripId || !isOnline) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void reload(), RELOAD_DEBOUNCE_MS);
    };
    schedule();
    const client = supabase as unknown as RealtimeClient;
    if (typeof client.channel !== "function") return () => { if (timer) clearTimeout(timer); };
    const channel = client
      .channel(`guide:${tripId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "guide_sessions", filter: `trip_id=eq.${tripId}` }, schedule)
      // No trip_id column: row level security limits the rows each member receives.
      .on("postgres_changes", { event: "*", schema: "public", table: "guide_narrations" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "guide_participants" }, schedule);
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") schedule();
    });
    return () => {
      if (timer) clearTimeout(timer);
      void client.removeChannel?.(channel);
    };
  }, [enabled, tripId, isOnline, reload]);

  // Back to the tab or back online: the state may have moved on while away.
  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled, reload]);

  // The device's offset to the server clock, measured again from time to time.
  useEffect(() => {
    if (!enabled || !isOnline) return;
    let cancelled = false;
    const run = async () => {
      const offset = await measureClock();
      if (!cancelled && offset !== null) setClockOffset(offset);
    };
    void run();
    const interval = setInterval(() => void run(), CLOCK_RESYNC_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [enabled, isOnline]);

  const session = load.status === "ready" ? load.session : null;
  const participants = useMemo(() => (load.status === "ready" ? load.participants : []), [load]);
  const joined = Boolean(session && participants.some((participant) => participant.user_id === userId));
  const isHost = Boolean(session && session.host_user_id === userId);

  // Presence: who has the guide open right now, and who is listening.
  useEffect(() => {
    const sessionId = session?.id;
    if (!sessionId || !joined || !isOnline) return;
    const client = supabase as unknown as RealtimeClient;
    if (typeof client.channel !== "function") return;
    const channel = client.channel(`guide-presence:${sessionId}`, { config: { presence: { key: userId } } });
    const sync = () => {
      const state = channel.presenceState?.() ?? {};
      setPresence(Object.entries(state).map(([key, metas]) => ({ userId: key, listening: metas.some((meta) => meta.listening === true) })));
    };
    channel.on("presence", { event: "sync" }, sync).subscribe((status) => {
      if (status === "SUBSCRIBED") void channel.track?.({ listening: false });
    });
    presenceChannel.current = channel;
    return () => {
      presenceChannel.current = null;
      void client.removeChannel?.(channel);
      setPresence([]);
    };
  }, [session?.id, joined, isOnline, userId]);

  useEffect(() => {
    void presenceChannel.current?.track?.({ listening });
  }, [listening, presence.length]);

  // Members keep their seat; the host's heartbeat carries its device state (use-guide-host).
  useEffect(() => {
    const sessionId = session?.id;
    if (!sessionId || !joined || isHost || !isOnline) return;
    const interval = setInterval(() => void heartbeat(sessionId), HEARTBEAT_MS);
    return () => clearInterval(interval);
  }, [session?.id, joined, isHost, isOnline]);

  // Names of the places the host reports, read from the shared cache.
  const placeIds = useMemo(() => [session?.current_place_id, session?.next_place_id].filter((id): id is string => Boolean(id)), [session?.current_place_id, session?.next_place_id]);
  useEffect(() => {
    const missing = placeIds.filter((id) => !places[id]);
    if (missing.length === 0) return;
    let cancelled = false;
    void (async () => {
      const { data } = await supabase.from("guide_places").select("id, name, category").in("id", missing);
      if (cancelled || !data) return;
      setPlaces((previous) => ({ ...previous, ...Object.fromEntries((data as Array<Pick<GuidePlace, "id" | "name" | "category">>).map((row) => [row.id, row])) }));
    })();
    return () => {
      cancelled = true;
    };
  }, [placeIds, places]);

  const hostParticipant = session ? participants.find((participant) => participant.user_id === session.host_user_id) : undefined;
  const hostPresent = Boolean(session && presence.some((entry) => entry.userId === session.host_user_id));

  return {
    load,
    session,
    narrations: load.status === "ready" ? load.narrations : [],
    participants,
    presence,
    places,
    joined,
    isHost,
    clockOffset,
    listening,
    setListening,
    reload,
    /** The host's last heartbeat, to offer taking over when it went silent. */
    hostLastSeen: hostParticipant ? Date.parse(hostParticipant.last_seen_at) : null,
    hostPresent,
  };
}
