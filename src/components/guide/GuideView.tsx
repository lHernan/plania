"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Camera, Compass, FastForward, Headphones, HelpCircle, LogOut, MapPin, Navigation, Pause, Play, RefreshCw, RotateCcw, Sparkles,
  Square, Star, Sun, Users, Volume2, VolumeX, WifiOff,
} from "lucide-react";
import { useI18n } from "@/components/I18nProvider";
import { memberShortName } from "@/lib/trip-people";
import { useTripMembers } from "@/components/memories/use-trip-members";
import { useConfirmDialog } from "@/hooks/use-confirm-dialog";
import { useGuideHost } from "@/hooks/use-guide-host";
import { useGuidePlayer } from "@/hooks/use-guide-player";
import { HOST_STALE_MS, useGuideSession } from "@/hooks/use-guide-session";
import {
  controlSession, explainPhoto, joinSession, leaveSession, loadFavorites, requestNarration, setFavorite, startSession, takeOverSession,
  updateSettings, type ControlAction, type GuideError,
} from "@/lib/guide/client";
import { photoToJpegDataUrl } from "@/lib/guide/photo-image";
import { guideStatus, hostMainAction, type MainAction } from "@/lib/guide/sync";
import {
  GUIDE_INTENSITIES, GUIDE_LANGUAGES, GUIDE_MODES, GUIDE_PERSONALITIES, GUIDE_VOICES, type GuideSettings, type NarrationKind,
} from "@/lib/guide/types";
import { useAuthStore } from "@/store/use-auth-store";
import { useItineraryStore } from "@/store/use-itinerary-store";
import { useOfflineStore } from "@/store/use-offline-store";

const card = "rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4";
const sectionTitle = "text-xs font-black uppercase tracking-wider text-[var(--color-text-muted)]";
const primaryButton =
  "min-h-11 inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--color-primary)] px-4 text-sm font-black text-white transition-colors hover:bg-[var(--color-primary-hover)] disabled:opacity-50 disabled:pointer-events-none";
const secondaryButton =
  "min-h-11 inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-sm font-bold text-[var(--color-text)] transition-colors hover:bg-[var(--color-surface-subtle)] disabled:opacity-50 disabled:pointer-events-none";
const chip = (selected: boolean) =>
  `min-h-11 rounded-xl border px-3 text-sm font-bold transition-colors ${
    selected
      ? "border-[var(--color-primary)] bg-[var(--color-primary)]/10 text-[var(--color-primary)]"
      : "border-[var(--color-border)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)]"
  }`;

const MAIN_ACTION_LABELS: Record<MainAction, string> = { pause: "guide_pause", resume: "guide_resume", restart: "guide_restart" };

const CONSENT_KEY ="tachao_guide_location_consent";
const DEFAULT_SETTINGS: Omit<GuideSettings, "language"> = { voice: "coral", personality: "storyteller", mode: "auto", intensity: "normal" };

function readConsent(): boolean {
  try {
    return localStorage.getItem(CONSENT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeConsent(value: boolean) {
  try {
    if (value) localStorage.setItem(CONSENT_KEY, "1");
    else localStorage.removeItem(CONSENT_KEY);
  } catch {
    // Storage unavailable: consent lasts for this visit only.
  }
}

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function formatDistance(meters: number, lang: string): string {
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toLocaleString(lang, { maximumFractionDigits: 1 })} km`;
}

type GuideViewProps = { tripId: string; isDraft?: boolean };

/** The "Guide" section of a trip: one shared, live AI tour guide for the whole group (odd/tasks/tachao-guide.md). */
export function GuideView({ tripId, isDraft = false }: GuideViewProps) {
  const { t, lang } = useI18n();
  const user = useAuthStore((state) => state.user);
  const userId = user?.id ?? "";
  const isRegistered = Boolean(user && !user.is_anonymous);
  const isOnline = useOfflineStore((state) => state.isOnline);
  const enabled = Boolean(tripId) && !isDraft && Boolean(userId);
  const guide = useGuideSession(tripId, userId, enabled);
  const { members } = useTripMembers(tripId, enabled);
  const { confirm, dialog } = useConfirmDialog();
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [settings, setSettings] = useState<GuideSettings>(() => ({ ...DEFAULT_SETTINGS, language: lang === "en" ? "en" : "es" }));

  useEffect(() => {
    queueMicrotask(() => setConsent(readConsent()));
  }, []);

  const { session, narrations, joined, isHost, clockOffset, listening, setListening, presence, places } = guide;
  const currentNarration = useMemo(
    () => narrations.find((narration) => narration.id === session?.current_narration_id) ?? null,
    [narrations, session?.current_narration_id],
  );
  const player = useGuidePlayer({
    session,
    narration: currentNarration,
    clockOffset,
    listening: joined && listening,
    onSystemPause: () => setListening(false),
    onSystemPlay: () => setListening(true),
  });

  // Today's plan helps the guide pick and connect stories.
  const activeTrip = useItineraryStore((store) => store.activeTrip);
  const itineraryNames = useMemo(() => {
    if (activeTrip?.id !== tripId) return [];
    const today = todayIso();
    return activeTrip.days.filter((day) => day.date === today).flatMap((day) => day.activities.map((activity) => activity.title));
  }, [activeTrip, tripId]);

  const host = useGuideHost({
    session,
    isHost,
    locationConsent: consent,
    narrations,
    playbackState: player.playback.state,
    clockOffset,
    itineraryNames,
  });

  const narrationIds = useMemo(() => narrations.map((narration) => narration.id).join(","), [narrations]);
  useEffect(() => {
    if (!joined || !narrationIds) return;
    let cancelled = false;
    void loadFavorites(narrationIds.split(",")).then((set) => {
      if (!cancelled) setFavorites(set);
    });
    return () => {
      cancelled = true;
    };
  }, [joined, narrationIds]);

  const nameOf = (id: string) => {
    const member = members.find((m) => m.userId === id);
    return member ? memberShortName(member) : t("guide_someone");
  };

  const errorText = (error: GuideError) => t(`guide_error_${error}`);

  async function run<T>(action: () => Promise<{ ok: true; data: T } | { ok: false; error: GuideError }>, onOk?: (data: T) => void) {
    setBusy(true);
    setMessage(null);
    const result = await action();
    setBusy(false);
    if (result.ok) onOk?.(result.data);
    else setMessage(errorText(result.error));
    await guide.reload();
    return result.ok;
  }

  function giveConsent(value: boolean) {
    setConsent(value);
    writeConsent(value);
  }

  async function start() {
    player.unlock();
    const result = await startSession(tripId, settings);
    if (!result.ok && result.error === "session_exists") {
      // Someone started it a moment earlier: join theirs.
      await guide.reload();
      return;
    }
    if (result.ok) setListening(true);
    else setMessage(errorText(result.error));
    await guide.reload();
  }

  async function join() {
    if (!session) return;
    player.unlock();
    await run(() => joinSession(session.id), () => setListening(true));
  }

  async function ask(kind: NarrationKind) {
    if (!session) return;
    setBusy(true);
    setMessage(t("guide_preparing"));
    let result = await requestNarration(session.id, kind, kind === "intro" && isHost ? host.decision?.current?.id : undefined);
    // Already told here: tell more instead.
    if (!result.ok && result.error === "already_narrated") result = await requestNarration(session.id, "more");
    setBusy(false);
    setMessage(result.ok ? null : errorText(result.error));
  }

  /** The host photographs what they want explained: a known nearby place is told from its article. */
  async function explainPhotoFile(file: File) {
    if (!session) return;
    setBusy(true);
    setMessage(t("guide_photo_looking"));
    const image = await photoToJpegDataUrl(file);
    if (!image) {
      setBusy(false);
      setMessage(t("guide_photo_unreadable"));
      return;
    }
    const identified = await explainPhoto(session.id, image, host.position);
    let result: Awaited<ReturnType<typeof requestNarration>> = identified.ok ? { ok: true, data: null } : identified;
    const place = identified.ok ? identified.data.place : null;
    if (place) {
      setMessage(t("guide_photo_found", { place: place.name }));
      result = await requestNarration(session.id, "intro", place.id);
      // Already told here: tell more about it instead.
      if (!result.ok && result.error === "already_narrated") result = await requestNarration(session.id, "more", place.id);
    }
    setBusy(false);
    setMessage(result.ok ? null : errorText(result.error));
  }

  async function control(action: ControlAction) {
    if (!session) return;
    if (action === "end" && !(await confirm({ message: t("guide_end_confirm"), confirmLabel: t("guide_end") }))) return;
    await run(() => controlSession(session.id, action, session.version));
  }

  async function toggleFavorite(id: string) {
    const next = !favorites.has(id);
    if (await setFavorite(id, next)) {
      setFavorites((previous) => {
        const copy = new Set(previous);
        if (next) copy.add(id);
        else copy.delete(id);
        return copy;
      });
    }
  }

  if (isDraft) return <Notice icon={<Compass size={20} />} text={t("guide_draft")} />;
  if (!isRegistered) return <Notice icon={<Compass size={20} />} text={t("guide_sign_in")} />;
  if (guide.load.status === "loading") return <Notice icon={<Compass size={20} className="animate-spin" />} text={t("guide_loading")} />;
  if (guide.load.status === "error") return <Notice icon={<WifiOff size={20} />} text={isOnline ? t("guide_load_failed") : t("guide_error_offline")} />;

  // No live guide: start one.
  if (!session) {
    return (
      <div className="space-y-4">
        {dialog}
        <GuideHero title={t("guide_title")} subtitle={t("guide_intro")} speaking={false} />
        <section className={`${card} space-y-4`} aria-label={t("guide_settings")}>
          <SettingsForm settings={settings} onChange={setSettings} />
          <ConsentBox checked={consent} onChange={giveConsent} />
          <button type="button" className={`${primaryButton} w-full`} disabled={busy || !isOnline} onClick={() => void start()}>
            <Headphones size={18} aria-hidden="true" />
            {t("guide_start")}
          </button>
          {!isOnline && <p className="text-sm text-[var(--color-text-muted)]">{t("guide_error_offline")}</p>}
          {message && <p role="alert" className="text-sm font-bold text-[var(--color-danger)]">{message}</p>}
        </section>
        <p className="text-xs text-[var(--color-text-muted)]">{t("guide_background_note")}</p>
      </div>
    );
  }

  // A guide is live, and this member has not joined it yet.
  if (!joined) {
    return (
      <div className="space-y-4">
        <GuideHero title={t("guide_title")} subtitle={t("guide_live_hosted_by", { name: nameOf(session.host_user_id) })} speaking />
        <section className={`${card} space-y-3`}>
          <p className="text-sm text-[var(--color-text-secondary)]">{t("guide_join_hint")}</p>
          <button type="button" className={`${primaryButton} w-full`} disabled={busy || !isOnline} onClick={() => void join()}>
            <Headphones size={18} aria-hidden="true" />
            {t("guide_join")}
          </button>
          {message && <p role="alert" className="text-sm font-bold text-[var(--color-danger)]">{message}</p>}
        </section>
      </div>
    );
  }

  const status = guideStatus(session, player.playback.state);
  const mainAction = hostMainAction(session, player.playback, player.durationMs);
  const currentPlace = session.current_place_id ? places[session.current_place_id]?.name : null;
  const nextPlace = session.next_place_id ? places[session.next_place_id]?.name : null;
  const listeners = presence.filter((entry) => entry.listening).length;
  const hostStale = !isHost && !guide.hostPresent && (guide.hostLastSeen === null || player.now - guide.hostLastSeen > HOST_STALE_MS);
  const history = [...narrations].reverse();

  return (
    <div className="space-y-4">
      {dialog}
      <GuideHero
        title={t("guide_title")}
        subtitle={t(`guide_personality_${session.personality}`)}
        speaking={status === "narrating"}
        status={<StatusPill status={status} label={t(`guide_status_${status}`)} />}
      />

      {/* Where the group is */}
      <section className={`${card} grid gap-3 sm:grid-cols-2`} aria-label={t("guide_where")}>
        <div className="flex items-start gap-3">
          <MapPin size={18} className="mt-0.5 shrink-0 text-[var(--color-primary)]" aria-hidden="true" />
          <div className="min-w-0">
            <p className={sectionTitle}>{t("guide_current_place")}</p>
            <p className="truncate font-bold text-[var(--color-text)]">{currentPlace ?? t("guide_no_place")}</p>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <Navigation size={18} className="mt-0.5 shrink-0 text-[var(--color-primary)]" aria-hidden="true" />
          <div className="min-w-0">
            <p className={sectionTitle}>{t("guide_next_place")}</p>
            <p className="truncate font-bold text-[var(--color-text)]">
              {nextPlace ?? t("guide_no_place")}
              {nextPlace && session.next_place_distance_m !== null ? (
                <span className="font-normal text-[var(--color-text-muted)]"> · {formatDistance(session.next_place_distance_m, lang)}</span>
              ) : null}
            </p>
          </div>
        </div>
      </section>

      {/* What the guide is telling */}
      <section className={`${card} space-y-3`} aria-live="polite" aria-label={t("guide_transcript")}>
        <div className="flex items-center justify-between gap-2">
          <p className={sectionTitle}>{t("guide_transcript")}</p>
          {currentNarration?.audio_path ? (
            player.replaying ? (
              <button type="button" className={secondaryButton} onClick={player.backToLive}>{t("guide_back_to_live")}</button>
            ) : (
              <button type="button" className={secondaryButton} onClick={player.replay}>
                <RotateCcw size={16} aria-hidden="true" />
                {t("guide_replay")}
              </button>
            )
          ) : null}
        </div>
        {currentNarration ? (
          <>
            <h2 className="text-lg font-black text-[var(--color-text)]">{currentNarration.title}</h2>
            <p className="max-h-64 overflow-y-auto whitespace-pre-line text-[15px] leading-relaxed text-[var(--color-text-secondary)]">{currentNarration.narration_text}</p>
            {player.durationMs ? <Progress positionMs={player.playback.positionMs} durationMs={player.durationMs} /> : null}
            {!currentNarration.audio_path && <p className="text-sm text-[var(--color-text-muted)]">{t("guide_text_only")}</p>}
          </>
        ) : (
          <p className="text-sm text-[var(--color-text-muted)]">{t(session.mode === "auto" ? "guide_waiting_auto" : "guide_waiting_manual")}</p>
        )}
        {player.issue === "blocked" && listening && (
          <button type="button" className={`${primaryButton} w-full`} onClick={player.unlock}>
            <Volume2 size={18} aria-hidden="true" />
            {t("guide_tap_to_listen")}
          </button>
        )}
        {player.issue === "audio_failed" && <p className="text-sm text-[var(--color-text-muted)]">{t("guide_audio_failed")}</p>}
      </section>

      {/* Controls */}
      <section className={`${card} space-y-3`} aria-label={t("guide_controls")}>
        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            className={secondaryButton}
            aria-pressed={listening}
            onClick={() => {
              if (!listening) player.unlock();
              setListening(!listening);
            }}
          >
            {listening ? <Volume2 size={18} aria-hidden="true" /> : <VolumeX size={18} aria-hidden="true" />}
            {listening ? t("guide_listening_on") : t("guide_listening_off")}
          </button>
          {isHost && (
            <>
              <button
                type="button"
                className="inline-flex h-16 w-16 items-center justify-center rounded-full bg-[var(--color-primary)] text-white shadow-lg transition-transform active:scale-95 disabled:opacity-50"
                disabled={busy}
                aria-label={t(MAIN_ACTION_LABELS[mainAction])}
                onClick={() => {
                  // A tap: lets this phone play the story again (and turns listening back on).
                  if (mainAction !== "pause") {
                    player.unlock();
                    setListening(true);
                  }
                  void control(mainAction);
                }}
              >
                {mainAction === "pause" ? <Pause size={28} aria-hidden="true" /> : <Play size={28} aria-hidden="true" />}
              </button>
              <button type="button" className={secondaryButton} disabled={busy || !currentNarration} onClick={() => void control("skip")} aria-label={t("guide_skip")}>
                <FastForward size={18} aria-hidden="true" />
                <span className="hidden sm:inline">{t("guide_skip")}</span>
              </button>
            </>
          )}
        </div>
        {isHost && (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <button type="button" className={secondaryButton} disabled={busy || !isOnline} onClick={() => void ask("intro")}>
            <HelpCircle size={16} aria-hidden="true" />
            {t("guide_ask_what")}
          </button>
          <button type="button" className={secondaryButton} disabled={busy || !isOnline} onClick={() => void ask("curious")}>
            <Sparkles size={16} aria-hidden="true" />
            {t("guide_ask_curious")}
          </button>
          <button type="button" className={secondaryButton} disabled={busy || !isOnline} onClick={() => void ask("more")}>
            <Star size={16} aria-hidden="true" />
            {t("guide_ask_more")}
          </button>
          {/* A file input with capture opens the rear camera on phones and a file picker elsewhere. */}
          <label className={`${secondaryButton} cursor-pointer ${busy || !isOnline ? "pointer-events-none opacity-50" : ""}`}>
              <Camera size={16} aria-hidden="true" />
              {t("guide_ask_photo")}
              <input
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                disabled={busy || !isOnline}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void explainPhotoFile(file);
                }}
              />
            </label>
        </div>
        )}
        {message && <p role="status" className="text-sm font-bold text-[var(--color-text-secondary)]">{message}</p>}
        {!isOnline && <p className="text-sm text-[var(--color-text-muted)]">{t("guide_error_offline")}</p>}
      </section>

      {/* People */}
      <section className={`${card} flex flex-wrap items-center justify-between gap-3`} aria-label={t("guide_people")}>
        <div className="flex items-center gap-2 text-sm text-[var(--color-text-secondary)]">
          <Users size={18} aria-hidden="true" />
          {t("guide_people_count", { connected: presence.length, listening: listeners })}
        </div>
        <ul className="flex flex-wrap gap-1.5">
          {presence.map((entry) => (
            <li
              key={entry.userId}
              className={`rounded-full px-2.5 py-1 text-xs font-bold ${entry.listening ? "bg-[var(--color-primary)]/10 text-[var(--color-primary)]" : "bg-[var(--color-surface-subtle)] text-[var(--color-text-muted)]"}`}
            >
              {entry.userId === session.host_user_id ? `${nameOf(entry.userId)} · ${t("guide_host")}` : nameOf(entry.userId)}
            </li>
          ))}
        </ul>
        {hostStale && (
          <button type="button" className={`${secondaryButton} w-full`} disabled={busy} onClick={() => void run(() => takeOverSession(session.id))}>
            {t("guide_take_over")}
          </button>
        )}
      </section>

      {/* Host: location, battery, settings */}
      {isHost && (
        <section className={`${card} space-y-3`} aria-label={t("guide_host_tools")}>
          {!consent ? (
            <ConsentBox checked={consent} onChange={giveConsent} />
          ) : (
            <>
              <GpsLine status={host.gps} />
              <PlacesLine lookup={host.lookup} />
              <button type="button" className={`${secondaryButton} w-full`} disabled={!isOnline || host.lookup.status === "searching"} onClick={host.searchAgain}>
                <RefreshCw size={16} aria-hidden="true" />
                {t("guide_search_again")}
              </button>
            </>
          )}
          {host.wakeLockSupported && consent && (
            <label className="flex min-h-11 items-center gap-3 text-sm text-[var(--color-text-secondary)]">
              <input type="checkbox" className="h-5 w-5 accent-[var(--color-primary)]" checked={host.keepAwake} onChange={host.toggleKeepAwake} />
              <Sun size={16} aria-hidden="true" />
              {t("guide_keep_awake")}
            </label>
          )}
          {host.lowBattery && <p className="text-sm font-bold text-[var(--color-danger)]">{t("guide_low_battery")}</p>}
          <p className="text-xs text-[var(--color-text-muted)]">{t("guide_background_note")}</p>
          <details className="rounded-xl border border-[var(--color-border)] p-3">
            <summary className="min-h-11 cursor-pointer content-center text-sm font-bold text-[var(--color-text)]">{t("guide_settings")}</summary>
            <div className="mt-3 space-y-4">
              <SettingsForm
                settings={session}
                onChange={(next) => void run(() => updateSettings(session.id, next))}
                disabled={busy}
              />
            </div>
          </details>
          <button type="button" className={`${secondaryButton} w-full text-[var(--color-danger)]`} disabled={busy} onClick={() => void control("end")}>
            <Square size={16} aria-hidden="true" />
            {t("guide_end")}
          </button>
        </section>
      )}
      {!isHost && (
        <button type="button" className={`${secondaryButton} w-full`} disabled={busy} onClick={() => void run(() => leaveSession(session.id), () => setListening(false))}>
          <LogOut size={16} aria-hidden="true" />
          {t("guide_leave")}
        </button>
      )}

      {/* Stories told so far */}
      {history.length > 0 && (
        <section className={`${card} space-y-2`} aria-label={t("guide_history")}>
          <p className={sectionTitle}>{t("guide_history")}</p>
          <ul className="divide-y divide-[var(--color-border)]">
            {history.map((narration) => (
              <li key={narration.id} className="flex items-start gap-2 py-2">
                <details className="min-w-0 flex-1">
                  <summary className="min-h-11 cursor-pointer content-center font-bold text-[var(--color-text)]">{narration.title}</summary>
                  <p className="mt-1 whitespace-pre-line text-sm text-[var(--color-text-secondary)]">{narration.narration_text}</p>
                </details>
                <button
                  type="button"
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl text-[var(--color-text-muted)] hover:text-[var(--color-primary)]"
                  aria-pressed={favorites.has(narration.id)}
                  aria-label={favorites.has(narration.id) ? t("guide_unfavorite") : t("guide_favorite")}
                  onClick={() => void toggleFavorite(narration.id)}
                >
                  <Star size={18} fill={favorites.has(narration.id) ? "currentColor" : "none"} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <p className="text-xs text-[var(--color-text-muted)]">{t("guide_source_attribution")}</p>
        </section>
      )}
    </div>
  );
}

function Notice({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className={`${card} flex items-center gap-3 text-sm text-[var(--color-text-secondary)]`} role="status">
      <span className="text-[var(--color-primary)]">{icon}</span>
      {text}
    </div>
  );
}

function GuideHero({ title, subtitle, speaking, status }: { title: string; subtitle: string; speaking: boolean; status?: React.ReactNode }) {
  return (
    <header className={`${card} flex items-center gap-4`}>
      <div className="relative h-16 w-16 shrink-0" aria-hidden="true">
        {speaking && <span className="absolute inset-0 animate-ping rounded-full bg-[var(--color-primary)]/25 motion-reduce:animate-none" />}
        <span className="relative flex h-16 w-16 items-center justify-center rounded-full bg-[var(--color-primary)] text-white">
          <Headphones size={28} />
        </span>
      </div>
      <div className="min-w-0 flex-1">
        <h1 className="text-xl font-black text-[var(--color-text)]">{title}</h1>
        <p className="text-sm text-[var(--color-text-secondary)]">{subtitle}</p>
      </div>
      {status}
    </header>
  );
}

function StatusPill({ status, label }: { status: string; label: string }) {
  const tone = status === "narrating"
    ? "bg-[var(--color-primary)] text-white"
    : status === "paused" || status === "unavailable"
      ? "bg-[var(--color-surface-subtle)] text-[var(--color-text-secondary)]"
      : "bg-[var(--color-primary)]/10 text-[var(--color-primary)]";
  return <span className={`shrink-0 rounded-full px-3 py-1 text-xs font-black uppercase tracking-wider ${tone}`}>{label}</span>;
}

function Progress({ positionMs, durationMs }: { positionMs: number; durationMs: number }) {
  const ratio = Math.max(0, Math.min(1, positionMs / durationMs));
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-subtle)]" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)}>
      <div className="h-full rounded-full bg-[var(--color-primary)] transition-[width] duration-500" style={{ width: `${ratio * 100}%` }} />
    </div>
  );
}

function GpsLine({ status }: { status: string }) {
  const { t } = useI18n();
  const bad = status === "denied" || status === "unavailable" || status === "inaccurate";
  return (
    <p className={`flex items-center gap-2 text-sm ${bad ? "font-bold text-[var(--color-danger)]" : "text-[var(--color-text-secondary)]"}`} role="status">
      <MapPin size={16} aria-hidden="true" />
      {t(`guide_gps_${status}`)}
    </p>
  );
}

/** What the guide found around the host, so a silent guide is never a mystery. */
function PlacesLine({ lookup }: { lookup: ReturnType<typeof useGuideHost>["lookup"] }) {
  const { t, lang } = useI18n();
  if (lookup.status === "idle") return null;
  const text = lookup.status === "searching"
    ? t("guide_places_searching")
    : lookup.status === "found" && lookup.nearest
      ? t("guide_places_found", { count: lookup.count, place: lookup.nearest.name, distance: formatDistance(lookup.nearest.distance, lang) })
      : lookup.status === "failed"
        ? t("guide_places_failed")
        : t("guide_places_none");
  return (
    <p className={`flex items-center gap-2 text-sm ${lookup.status === "failed" ? "font-bold text-[var(--color-danger)]" : "text-[var(--color-text-secondary)]"}`} role="status">
      <Compass size={16} aria-hidden="true" />
      {text}
    </p>
  );
}

function ConsentBox({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  const { t } = useI18n();
  return (
    <label className="flex items-start gap-3 rounded-xl bg-[var(--color-surface-subtle)] p-3 text-sm text-[var(--color-text-secondary)]">
      <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-primary)]" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>{t("guide_location_consent")}</span>
    </label>
  );
}

function SettingsForm({ settings, onChange, disabled = false }: { settings: GuideSettings; onChange: (settings: GuideSettings) => void; disabled?: boolean }) {
  const { t } = useI18n();
  const set = <K extends keyof GuideSettings>(key: K, value: GuideSettings[K]) => onChange({
    language: settings.language, voice: settings.voice, personality: settings.personality, mode: settings.mode, intensity: settings.intensity, [key]: value,
  });
  return (
    <fieldset className="space-y-4" disabled={disabled}>
      <div>
        <p className={`${sectionTitle} mb-2`}>{t("guide_language")}</p>
        <div className="flex flex-wrap gap-2">
          {GUIDE_LANGUAGES.map((value) => (
            <button key={value} type="button" className={chip(settings.language === value)} aria-pressed={settings.language === value} onClick={() => set("language", value)}>
              {t(`guide_language_${value}`)}
            </button>
          ))}
        </div>
      </div>
      <div>
        <p className={`${sectionTitle} mb-2`}>{t("guide_personality")}</p>
        <div className="flex flex-wrap gap-2">
          {GUIDE_PERSONALITIES.map((value) => (
            <button key={value} type="button" className={chip(settings.personality === value)} aria-pressed={settings.personality === value} onClick={() => set("personality", value)}>
              {t(`guide_personality_${value}`)}
            </button>
          ))}
        </div>
      </div>
      <label className="block">
        <span className={`${sectionTitle} mb-2 block`}>{t("guide_voice")}</span>
        <select
          className="min-h-11 w-full rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-sm text-[var(--color-text)]"
          value={settings.voice}
          onChange={(event) => set("voice", event.target.value as GuideSettings["voice"])}
        >
          {GUIDE_VOICES.map((value) => <option key={value} value={value}>{value.charAt(0).toUpperCase() + value.slice(1)}</option>)}
        </select>
      </label>
      <div>
        <p className={`${sectionTitle} mb-2`}>{t("guide_mode")}</p>
        <div className="flex flex-wrap gap-2">
          {GUIDE_MODES.map((value) => (
            <button key={value} type="button" className={chip(settings.mode === value)} aria-pressed={settings.mode === value} onClick={() => set("mode", value)}>
              {t(`guide_mode_${value}`)}
            </button>
          ))}
        </div>
      </div>
      <div>
        <p className={`${sectionTitle} mb-2`}>{t("guide_intensity")}</p>
        <div className="flex flex-wrap gap-2">
          {GUIDE_INTENSITIES.map((value) => (
            <button key={value} type="button" className={chip(settings.intensity === value)} aria-pressed={settings.intensity === value} onClick={() => set("intensity", value)}>
              {t(`guide_intensity_${value}`)}
            </button>
          ))}
        </div>
      </div>
    </fieldset>
  );
}
