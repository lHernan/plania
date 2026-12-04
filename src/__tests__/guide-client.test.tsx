// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { mockMatchMedia, renderWithI18n } from "./helpers/dom";

// S1, S5, S7, S8 (odd/tasks/tachao-guide.md): several members see one shared session through
// realtime, a reconnection catches up, only the host controls, and anyone can ask Tachi.

type Handler = (payload: unknown) => void;
type FakeChannel = { name: string; handlers: Handler[]; status?: (status: string) => void };

const backend = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  narrations: [] as Array<Record<string, unknown>>,
  participants: [] as Array<Record<string, unknown>>,
  channels: [] as FakeChannel[],
  online: new Map<string, boolean>(),
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
      getSession: async () => ({ data: { session: null } }),
      getUser: async () => ({ data: { user: null } }),
    },
    channel: (name: string) => {
      const channel: FakeChannel & Record<string, unknown> = {
        name,
        handlers: [],
        on(type: string, _config: unknown, handler: Handler) {
          if (type === "postgres_changes") channel.handlers.push(handler);
          return channel;
        },
        subscribe(status?: (value: string) => void) {
          channel.status = status;
          status?.("SUBSCRIBED");
          return channel;
        },
        track: async () => undefined,
        presenceState: () => ({}),
      };
      backend.channels.push(channel);
      return channel;
    },
    removeChannel: (channel: FakeChannel) => {
      backend.channels = backend.channels.filter((c) => c !== channel);
    },
    from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }),
  },
}));

vi.mock("@/lib/guide/client", async (original) => ({
  ...(await original<typeof import("@/lib/guide/client")>()),
  loadLiveSession: vi.fn(async () => ({
    ok: true,
    data: { session: backend.session ? { ...backend.session } : null, narrations: [...backend.narrations], participants: [...backend.participants] },
  })),
  heartbeat: vi.fn(async () => ({ ok: true, data: null })),
  sampleServerClock: vi.fn(async () => null),
  startSession: vi.fn(async () => ({ ok: true, data: null })),
  joinSession: vi.fn(async () => ({ ok: true, data: null })),
  leaveSession: vi.fn(async () => ({ ok: true, data: null })),
  controlSession: vi.fn(async () => ({ ok: true, data: null })),
  requestNarration: vi.fn(async () => ({ ok: true, data: null })),
  loadFavorites: vi.fn(async () => new Set()),
  audioUrl: vi.fn(async () => "blob:audio"),
}));

vi.mock("@/components/memories/use-trip-members", () => ({
  useTripMembers: () => ({
    members: [
      { userId: "host", email: "ana@example.com", isOwner: true, displayName: "Ana" },
      { userId: "friend", email: "leo@example.com", isOwner: false, displayName: "Leo" },
    ],
    loading: false,
  }),
}));

const client = vi.mocked(await import("@/lib/guide/client"));
const { useGuideSession } = await import("@/hooks/use-guide-session");
const { GuideView } = await import("@/components/guide/GuideView");
const { useAuthStore } = await import("@/store/use-auth-store");

const SESSION = "11111111-1111-4111-8111-111111111111";

function liveSession(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION, trip_id: "trip", host_user_id: "host", status: "active", language: "es", voice: "coral",
    personality: "storyteller", mode: "auto", intensity: "normal", current_narration_id: null, playback_started_at: null,
    paused_position_ms: null, current_place_id: null, next_place_id: null, next_place_distance_m: null,
    host_activity: "listening", version: 3, started_at: "2026-11-28T10:00:00Z", ended_at: null, ...overrides,
  };
}

function narration(id: string, sequence: number) {
  return {
    id, session_id: SESSION, place_id: null, kind: "intro", title: `Story ${sequence}`, narration_text: `Text of story ${sequence}`,
    audio_path: null, duration_ms: 30_000, sequence_number: sequence, language: "es", created_at: "2026-11-28T10:00:00Z",
  };
}

/** A database change reaches every subscribed member. */
function broadcast() {
  for (const channel of backend.channels) channel.handlers.forEach((handler) => handler({}));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockMatchMedia();
  backend.session = liveSession();
  backend.narrations = [];
  backend.participants = [
    { session_id: SESSION, user_id: "host", joined_at: "2026-11-28T10:00:00Z", last_seen_at: new Date().toISOString() },
    { session_id: SESSION, user_id: "friend", joined_at: "2026-11-28T10:00:00Z", last_seen_at: new Date().toISOString() },
  ];
  backend.channels = [];
  HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  useAuthStore.setState({ user: { id: "host", is_anonymous: false, email: "ana@example.com" } } as never);
});
afterEach(() => cleanup());

describe("useGuideSession with several members", () => {
  it("shows every member the same session, then the same pause and the same new narration", async () => {
    const host = renderHook(() => useGuideSession("trip", "host", true));
    const friend = renderHook(() => useGuideSession("trip", "friend", true));
    await waitFor(() => {
      expect(host.result.current.session?.id).toBe(SESSION);
      expect(friend.result.current.session?.id).toBe(SESSION);
    });
    expect(host.result.current.isHost).toBe(true);
    expect(friend.result.current.isHost).toBe(false);
    expect(friend.result.current.joined).toBe(true);

    backend.session = liveSession({ status: "paused", paused_position_ms: 12_000, version: 4 });
    act(() => broadcast());
    await waitFor(() => {
      expect(host.result.current.session?.status).toBe("paused");
      expect(friend.result.current.session?.status).toBe("paused");
    });
    expect(friend.result.current.session?.paused_position_ms).toBe(12_000);

    backend.narrations = [narration("n1", 1)];
    backend.session = liveSession({ current_narration_id: "n1", playback_started_at: "2026-11-28T10:00:05Z", version: 5 });
    act(() => broadcast());
    await waitFor(() => {
      expect(host.result.current.session?.current_narration_id).toBe("n1");
      expect(friend.result.current.session?.current_narration_id).toBe("n1");
    });
    expect(friend.result.current.narrations.map((n) => n.title)).toEqual(["Story 1"]);
  });

  it("catches up after a lost connection when the channel subscribes again", async () => {
    const friend = renderHook(() => useGuideSession("trip", "friend", true));
    await waitFor(() => expect(friend.result.current.session?.id).toBe(SESSION));

    // Changes while disconnected never arrive as events...
    backend.narrations = [narration("n1", 1), narration("n2", 2)];
    backend.session = liveSession({ current_narration_id: "n2", version: 9 });
    // ...but the reconnection reloads the state.
    const tripChannel = backend.channels.find((channel) => channel.name === "guide:trip");
    act(() => tripChannel?.status?.("SUBSCRIBED"));
    await waitFor(() => expect(friend.result.current.session?.current_narration_id).toBe("n2"));
    expect(friend.result.current.narrations).toHaveLength(2);
  });

  it("sees the end of the session as no live guide", async () => {
    const friend = renderHook(() => useGuideSession("trip", "friend", true));
    await waitFor(() => expect(friend.result.current.session?.id).toBe(SESSION));
    backend.session = null;
    act(() => broadcast());
    await waitFor(() => expect(friend.result.current.session).toBeNull());
  });
});

describe("GuideView", () => {
  it("starts a guide for the group with the chosen settings", async () => {
    backend.session = null;
    renderWithI18n(<GuideView tripId="trip" />);
    const start = await screen.findByRole("button", { name: /Iniciar el guía para el grupo/ });
    expect(screen.getByRole("checkbox", { name: /Usar mi ubicación para el guía/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Historiador" }));
    fireEvent.click(start);
    await waitFor(() => expect(client.startSession).toHaveBeenCalledWith("trip", {
      language: "es", voice: "coral", personality: "historian", mode: "auto", intensity: "normal",
    }));
  });

  it("lets a member who has not joined yet join and listen", async () => {
    useAuthStore.setState({ user: { id: "late", is_anonymous: false } } as never);
    renderWithI18n(<GuideView tripId="trip" />);
    expect(await screen.findByText(/En directo, lo guía Ana/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Unirme y escuchar/ }));
    await waitFor(() => expect(client.joinSession).toHaveBeenCalledWith(SESSION));
  });

  it("gives the host the shared controls", async () => {
    renderWithI18n(<GuideView tripId="trip" />);
    fireEvent.click(await screen.findByRole("button", { name: "Pausar para todos" }));
    await waitFor(() => expect(client.controlSession).toHaveBeenCalledWith(SESSION, "pause", 3));
    expect(screen.getByRole("button", { name: /Finalizar el guía/ })).toBeTruthy();
  });

  it("plays a finished story again from the start for everyone instead of offering a pause", async () => {
    backend.narrations = [narration("n1", 1)];
    // Started 60 s ago, lasts 30 s: finished.
    backend.session = liveSession({ current_narration_id: "n1", playback_started_at: new Date(Date.now() - 60_000).toISOString() });
    renderWithI18n(<GuideView tripId="trip" />);
    fireEvent.click(await screen.findByRole("button", { name: "Escuchar de nuevo desde el inicio, para todos" }));
    await waitFor(() => expect(client.controlSession).toHaveBeenCalledWith(SESSION, "restart", 3));
    expect(screen.queryByRole("button", { name: "Pausar para todos" })).toBeNull();
  });

  it("stops this phone when the lock screen or headphones pause, and listens again on play", async () => {
    const handlers = new Map<string, (() => void) | null>();
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: { metadata: null, setActionHandler: (action: string, handler: (() => void) | null) => handlers.set(action, handler) },
    });
    try {
      renderWithI18n(<GuideView tripId="trip" />);
      await screen.findByRole("button", { name: "Pausar para todos" });
      fireEvent.click(screen.getByRole("button", { name: /Sonido desactivado/ }));
      expect(screen.getByRole("button", { name: /Sonido activado/ }).getAttribute("aria-pressed")).toBe("true");
      act(() => handlers.get("pause")?.());
      expect(screen.getByRole("button", { name: /Sonido desactivado/ }).getAttribute("aria-pressed")).toBe("false");
      act(() => handlers.get("play")?.());
      expect(screen.getByRole("button", { name: /Sonido activado/ })).toBeTruthy();
      expect(handlers.get("stop")).toBeTypeOf("function");
    } finally {
      delete (navigator as { mediaSession?: unknown }).mediaSession;
    }
  });

  it("does not give controls or story requests to other members", async () => {
    useAuthStore.setState({ user: { id: "friend", is_anonymous: false } } as never);
    renderWithI18n(<GuideView tripId="trip" />);
    expect(await screen.findByRole("button", { name: /Salir del guía/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pausar para todos" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Finalizar el guía/ })).toBeNull();
    // Every story spends AI and speech credits: only the host asks for them.
    for (const name of [/¿Qué estamos viendo\?/, /Cuéntanos algo curioso/, /Más historias/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("tells more when the host asks about a place already told", async () => {
    client.requestNarration.mockResolvedValueOnce({ ok: false, error: "already_narrated" });
    renderWithI18n(<GuideView tripId="trip" />);
    fireEvent.click(await screen.findByRole("button", { name: /¿Qué estamos viendo\?/ }));
    await waitFor(() => expect(client.requestNarration).toHaveBeenCalledTimes(2));
    expect(client.requestNarration.mock.calls[0].slice(0, 2)).toEqual([SESSION, "intro"]);
    expect(client.requestNarration.mock.calls[1]).toEqual([SESSION, "more"]);
  });

  it("shows the transcript of the current narration and says when there is no audio", async () => {
    backend.narrations = [narration("n1", 1)];
    backend.session = liveSession({ current_narration_id: "n1", playback_started_at: new Date().toISOString() });
    renderWithI18n(<GuideView tripId="trip" />);
    expect(await screen.findByRole("heading", { name: "Story 1" })).toBeTruthy();
    expect(screen.getAllByText("Text of story 1").length).toBeGreaterThan(0);
    expect(screen.getByText(/No se pudo generar el audio/)).toBeTruthy();
    expect(screen.getByText("Narrando")).toBeTruthy();
  });

  it("explains a refusal to invent facts", async () => {
    client.requestNarration.mockResolvedValueOnce({ ok: false, error: "no_facts" });
    renderWithI18n(<GuideView tripId="trip" />);
    fireEvent.click(await screen.findByRole("button", { name: /Cuéntanos algo curioso/ }));
    expect(await screen.findByText(/Tachi prefiere no inventar/)).toBeTruthy();
  });

  it("lets the host search again for the location and nearby places", async () => {
    const getCurrentPosition = vi.fn();
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: { watchPosition: vi.fn(() => 1), clearWatch: vi.fn(), getCurrentPosition },
    });
    localStorage.setItem("tachao_guide_location_consent", "1");
    try {
      renderWithI18n(<GuideView tripId="trip" />);
      fireEvent.click(await screen.findByRole("button", { name: "Buscar de nuevo" }));
      expect(getCurrentPosition).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), expect.objectContaining({ maximumAge: 0 }));
    } finally {
      localStorage.removeItem("tachao_guide_location_consent");
    }
  });

  it("asks guests and unsaved trips to sign in or save first", async () => {
    renderWithI18n(<GuideView tripId="trip" isDraft />);
    expect(screen.getByText(/Guarda el viaje primero/)).toBeTruthy();
    cleanup();
    useAuthStore.setState({ user: { id: "guest", is_anonymous: true } } as never);
    renderWithI18n(<GuideView tripId="trip" />);
    expect(screen.getByText(/Inicia sesión para usar el guía/)).toBeTruthy();
  });
});
