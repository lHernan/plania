import { beforeEach, describe, expect, it, vi } from "vitest";

// S2, S4, S5, S9, S12 (odd/tasks/tachao-guide.md): places come from the source, narrations are
// generated once on the server from those facts only, spoken by OpenAI and shared by publishing.
vi.mock("@/lib/ai/provider", () => ({ runAiPrompt: vi.fn(), runAiVisionPages: vi.fn() }));
vi.mock("@/lib/guide/tts", async (original) => ({ ...(await original<typeof import("@/lib/guide/tts")>()), synthesizeSpeech: vi.fn() }));
vi.mock("@/lib/guide/wikipedia", async (original) => ({
  ...(await original<typeof import("@/lib/guide/wikipedia")>()),
  searchNearbyPlaces: vi.fn(),
  searchPlaceByName: vi.fn(),
  fetchArticleText: vi.fn(),
}));

type Row = Record<string, unknown>;
type RpcResult = { data: unknown; error: { message: string } | null };

const SESSION = "11111111-1111-4111-8111-111111111111";
const PLACE = "22222222-2222-4222-8222-222222222222";

const db = vi.hoisted(() => ({
  user: { id: "host" } as { id: string; is_anonymous?: boolean } | null,
  tables: {} as Record<string, Row[]>,
  rpc: {} as Record<string, RpcResult | (() => RpcResult)>,
  rpcCalls: [] as Array<{ admin: boolean; fn: string; args: Record<string, unknown> }>,
  uploads: [] as Array<{ bucket: string; path: string }>,
  upserts: [] as Row[][],
}));

function query(table: string) {
  const filters: Array<(row: Row) => boolean> = [];
  let limit = Infinity;
  const rows = () => (db.tables[table] ?? []).filter((row) => filters.every((f) => f(row))).slice(0, limit);
  const builder = {
    select: () => builder,
    order: () => builder,
    in: (key: string, values: unknown[]) => {
      filters.push((row) => values.includes(row[key]));
      return builder;
    },
    not: (key: string) => {
      filters.push((row) => row[key] !== null && row[key] !== undefined);
      return builder;
    },
    limit: (n: number) => {
      limit = n;
      return builder;
    },
    eq: (key: string, value: unknown) => {
      filters.push((row) => row[key] === value);
      return builder;
    },
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    upsert: (input: Row[]) => {
      db.upserts.push(input);
      const stored = input.map((row, i) => ({ id: `place-${i}`, ...row }));
      return { select: async () => ({ data: stored, error: null }) };
    },
    then: (resolve: (value: { data: Row[]; error: null }) => unknown) => Promise.resolve({ data: rows(), error: null }).then(resolve),
  };
  return builder;
}

function client(admin: boolean) {
  return {
    auth: { getUser: async () => ({ data: { user: db.user }, error: db.user ? null : { message: "no session" } }) },
    from: (table: string) => query(table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      db.rpcCalls.push({ admin, fn, args });
      const result = db.rpc[fn];
      return (typeof result === "function" ? result() : result) ?? { data: null, error: null };
    },
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string) => {
          db.uploads.push({ bucket, path });
          return { data: { path }, error: null };
        },
      }),
    },
  };
}

vi.mock("@/lib/supabase-server", () => ({
  getAuthClient: () => client(false),
  getServiceRoleSupabase: () => client(true),
}));

const { runAiPrompt, runAiVisionPages } = vi.mocked(await import("@/lib/ai/provider"));
const { synthesizeSpeech } = vi.mocked(await import("@/lib/guide/tts"));
const wiki = vi.mocked(await import("@/lib/guide/wikipedia"));
const narrateRoute = await import("@/app/api/guide/narrate/route");
const placesRoute = await import("@/app/api/guide/places/route");
const photoRoute = await import("@/app/api/guide/photo/route");

const post = (url: string, body: unknown) =>
  new Request(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer t" }, body: JSON.stringify(body) });
const narrate = (body: unknown) => narrateRoute.POST(post("http://x/api/guide/narrate", body));
const places = (body: unknown) => placesRoute.POST(post("http://x/api/guide/places", body));
const photo = (body: unknown) => photoRoute.POST(post("http://x/api/guide/photo", body));

/** One MPEG-1 Layer III frame (128 kbps, 44.1 kHz) repeated: a valid MP3 of known length. */
function mp3(frames: number) {
  const bytes = new Uint8Array(frames * 417);
  for (let i = 0; i < frames; i++) bytes.set([0xff, 0xfb, 0x90, 0x00], i * 417);
  return bytes;
}

const longText = "Look at the tower in front of you. " + "It has a story the source tells. ".repeat(10);

beforeEach(() => {
  vi.clearAllMocks();
  db.user = { id: "host" };
  db.rpcCalls = [];
  db.uploads = [];
  db.upserts = [];
  db.tables = {
    guide_sessions: [{
      id: SESSION, trip_id: "trip", host_user_id: "host", status: "active", language: "es", voice: "coral",
      personality: "storyteller", current_place_id: PLACE, current_narration_id: null,
    }],
    guide_places: [{ id: PLACE, external_place_id: "wikipedia:es:1", name: "Sample Tower", category: "tower", description: "Facts from the article." }],
    guide_narrations: [],
    trips: [{ id: "trip", name: "Weekend" }],
    trip_days: [{ id: "d1", trip_id: "trip", date: "2026-11-28" }],
    activities: [{ id: "a1", trip_id: "trip", day_id: "d1", title: "Lunch at the market" }],
  };
  db.rpc = {
    guide_claim_generation: { data: true, error: null },
    consume_ai_quota: { data: [{ allowed: true, used: 1, remaining: 39 }], error: null },
    guide_publish_narration: { data: { id: "n1", sequence_number: 1 }, error: null },
  };
  runAiPrompt.mockResolvedValue(JSON.stringify({ title: "The tower", text: longText }));
  synthesizeSpeech.mockResolvedValue(mp3(50));
  wiki.fetchArticleText.mockResolvedValue(null);
});

describe("POST /api/guide/narrate", () => {
  it("generates once from the place facts, speaks it, stores the MP3 and publishes it to everyone", async () => {
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE, localDate: "2026-11-28" });
    expect(res.status).toBe(200);
    expect(runAiPrompt).toHaveBeenCalledTimes(1);
    const [, user, aiOptions] = runAiPrompt.mock.calls[0];
    expect(user).toContain("Facts from the article.");
    // The fast model, so the group is not kept waiting; reasoning models think inside the
    // budget, and 1,500 cut their JSON off (a 502 for the group).
    expect(aiOptions).toEqual({ maxTokens: 4000, tier: "fast" });
    // An intro may be reused by any trip later: it never carries this trip's plans, name or stories.
    expect(user).not.toContain("Lunch at the market");
    expect(user).not.toContain("Weekend");
    expect(synthesizeSpeech).toHaveBeenCalledWith(expect.stringContaining("Look at the tower"), { voice: "coral", personality: "storyteller", language: "es" });
    expect(db.uploads).toHaveLength(1);
    expect(db.uploads[0].bucket).toBe("guide-audio");
    expect(db.uploads[0].path).toMatch(new RegExp(`^${SESSION}/[0-9a-f-]{36}\\.mp3$`));

    const publish = db.rpcCalls.find((c) => c.fn === "guide_publish_narration");
    expect(publish?.admin).toBe(true);
    expect(publish?.args).toMatchObject({
      p_session_id: SESSION, p_place_id: PLACE, p_kind: "intro", p_title: "The tower",
      p_audio_path: db.uploads[0].path, p_duration_ms: Math.round((50 * 1152 * 1000) / 44100), p_requested_by: "host",
    });
    expect(publish?.args.p_narration_id).toBe(db.uploads[0].path.split("/")[1].replace(".mp3", ""));
    // The claim and the quota run with the caller's own client.
    expect(db.rpcCalls.find((c) => c.fn === "guide_claim_generation")?.admin).toBe(false);
    expect(db.rpcCalls.find((c) => c.fn === "consume_ai_quota")?.admin).toBe(false);
  });

  it("reuses an earlier narration of the same place, language, voice and personality without AI or speech", async () => {
    db.tables.guide_narrations.push({
      id: "old", session_id: "other-session", place_id: PLACE, kind: "intro", language: "es", voice: "coral", personality: "storyteller",
      title: "Old", narration_text: longText, audio_path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.mp3", duration_ms: 40_000,
    });
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reused: true });
    expect(runAiPrompt).not.toHaveBeenCalled();
    expect(synthesizeSpeech).not.toHaveBeenCalled();
    expect(db.rpcCalls.some((c) => c.fn === "consume_ai_quota")).toBe(false);
    expect(db.rpcCalls.find((c) => c.fn === "guide_publish_narration")?.args).toMatchObject({
      p_audio_path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.mp3", p_duration_ms: 40_000, p_title: "Old",
    });
  });

  it("never narrates the same place twice in a session", async () => {
    db.tables.guide_narrations.push({ id: "n0", session_id: SESSION, place_id: PLACE, kind: "intro" });
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_narrated", narrationId: "n0" });
    expect(runAiPrompt).not.toHaveBeenCalled();
  });

  it("lets only the host ask for stories, which spend AI and speech credits", async () => {
    db.user = { id: "friend" };
    for (const body of [{ kind: "intro", placeId: PLACE }, { kind: "curious" }, { kind: "more" }]) {
      const res = await narrate({ sessionId: SESSION, ...body });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "not_host" });
    }
    expect(db.rpcCalls.find((c) => c.fn === "guide_claim_generation")).toBeUndefined();
    expect(runAiPrompt).not.toHaveBeenCalled();
  });

  it("tells more from the full article about the place of the current narration", async () => {
    db.tables.guide_sessions[0].current_narration_id = "n0";
    db.tables.guide_narrations.push({ id: "n0", session_id: SESSION, place_id: PLACE, kind: "intro", title: "First", narration_text: "Told before." });
    wiki.fetchArticleText.mockResolvedValue("The whole article text.");
    const res = await narrate({ sessionId: SESSION, kind: "more" });
    expect(res.status).toBe(200);
    expect(wiki.fetchArticleText).toHaveBeenCalledWith("wikipedia:es:1");
    const [, user] = runAiPrompt.mock.calls[0];
    expect(user).toContain("The whole article text.");
    expect(user).toContain("First: Told before.");
  });

  it("refuses to narrate a place without facts instead of inventing them", async () => {
    db.tables.guide_places[0].description = null;
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "no_facts" });
    expect(runAiPrompt).not.toHaveBeenCalled();
    expect(db.rpcCalls.some((c) => c.fn === "guide_release_generation")).toBe(true);
  });

  it("answers busy while another narration is being generated, and stops at the session limit", async () => {
    db.rpc.guide_claim_generation = { data: false, error: null };
    expect((await narrate({ sessionId: SESSION, kind: "curious" })).status).toBe(409);
    db.rpc.guide_claim_generation = { data: null, error: { message: "guide_session_limit" } };
    const res = await narrate({ sessionId: SESSION, kind: "curious" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "session_limit" });
    expect(runAiPrompt).not.toHaveBeenCalled();
  });

  it("answers 429 over the daily quota and frees the session", async () => {
    db.rpc.consume_ai_quota = { data: [{ allowed: false, used: 40, remaining: 0 }], error: null };
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE });
    expect(res.status).toBe(429);
    expect(runAiPrompt).not.toHaveBeenCalled();
    expect(db.rpcCalls.some((c) => c.fn === "guide_release_generation")).toBe(true);
  });

  it("still shares the transcript when speech fails", async () => {
    synthesizeSpeech.mockRejectedValue(new Error("tts down"));
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ audio: false });
    expect(db.uploads).toHaveLength(0);
    const args = db.rpcCalls.find((c) => c.fn === "guide_publish_narration")?.args;
    expect(args).toMatchObject({ p_audio_path: null });
    // A reading time, so the text-only story ends for everyone and the guide goes on.
    const words = longText.trim().split(/\s+/).length;
    expect(words).toBeGreaterThan(50);
    expect(args?.p_duration_ms).toBe(Math.round((words / 2.5) * 1000));
  });

  it("connects curious facts and further stories with today's plan and earlier stories", async () => {
    db.tables.guide_narrations.push({ id: "n0", session_id: SESSION, place_id: PLACE, kind: "intro", title: "First", narration_text: "Told before." });
    const res = await narrate({ sessionId: SESSION, kind: "curious", localDate: "2026-11-28" });
    expect(res.status).toBe(200);
    const [, user] = runAiPrompt.mock.calls[0];
    expect(user).toContain("Lunch at the market");
    expect(user).toContain("Weekend");
    expect(user).toContain("First: Told before.");
  });

  it("does not publish a second intro when another request told the place meanwhile", async () => {
    db.rpc.guide_claim_generation = () => {
      db.tables.guide_narrations.push({ id: "raced", session_id: SESSION, place_id: PLACE, kind: "intro" });
      return { data: true, error: null };
    };
    const res = await narrate({ sessionId: SESSION, kind: "intro", placeId: PLACE });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_narrated", narrationId: "raced" });
    expect(runAiPrompt).not.toHaveBeenCalled();
    expect(db.rpcCalls.some((c) => c.fn === "guide_release_generation")).toBe(true);
  });

  it("frees the session when the AI fails or replies badly", async () => {
    runAiPrompt.mockRejectedValueOnce(new Error("down"));
    expect((await narrate({ sessionId: SESSION, kind: "curious" })).status).toBe(503);
    runAiPrompt.mockResolvedValueOnce("not json");
    expect((await narrate({ sessionId: SESSION, kind: "curious" })).status).toBe(502);
    expect(db.rpcCalls.filter((c) => c.fn === "guide_release_generation")).toHaveLength(2);
    expect(db.rpcCalls.some((c) => c.fn === "guide_publish_narration")).toBe(false);
  });

  it("requires a registered member and a live session", async () => {
    db.user = null;
    expect((await narrate({ sessionId: SESSION, kind: "intro" })).status).toBe(401);
    db.user = { id: "guest", is_anonymous: true };
    expect((await narrate({ sessionId: SESSION, kind: "intro" })).status).toBe(401);
    db.user = { id: "host" };
    expect((await narrate({ sessionId: "33333333-3333-4333-8333-333333333333", kind: "intro" })).status).toBe(404);
    expect((await narrate({ sessionId: SESSION, kind: "story" })).status).toBe(400);
    db.tables.guide_sessions[0].status = "ended";
    expect((await narrate({ sessionId: SESSION, kind: "intro" })).status).toBe(409);
  });
});

describe("POST /api/guide/places", () => {
  const found = [{
    external_place_id: "wikipedia:es:1", name: "Sample Tower", latitude: 40.001, longitude: -3.001, category: "tower",
    description: "Facts.", source_url: "https://es.wikipedia.org/wiki/Sample", importance: 0.7,
  }];

  it("finds places around the host, caches them and returns their ids without storing the position", async () => {
    wiki.searchNearbyPlaces.mockResolvedValue(found);
    const res = await places({ sessionId: SESSION, lat: 40, lon: -3, speed: 1 });
    expect(res.status).toBe(200);
    expect(wiki.searchNearbyPlaces).toHaveBeenCalledWith("es", 40, -3, 600);
    const body = await res.json();
    expect(body.places).toEqual([{ id: "place-0", name: "Sample Tower", latitude: 40.001, longitude: -3.001, category: "tower", importance: 0.7 }]);
    expect(body.attribution).toBe("Wikipedia");
    expect(db.upserts[0][0]).not.toHaveProperty("importance");
    expect(JSON.stringify(db.upserts)).not.toContain('"lat":40,');
  });

  it("is for the host of a live session only", async () => {
    db.user = { id: "friend" };
    expect((await places({ sessionId: SESSION, lat: 40, lon: -3 })).status).toBe(403);
    db.user = { id: "host" };
    expect((await places({ sessionId: SESSION, lat: 200, lon: -3 })).status).toBe(400);
    wiki.searchNearbyPlaces.mockRejectedValue(new Error("down"));
    expect((await places({ sessionId: SESSION, lat: 40, lon: -3 })).status).toBe(502);
  });
});

describe("POST /api/guide/photo", () => {
  const image = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const nearby = (name: string, lat: number, id: number) => ({
    external_place_id: `wikipedia:es:${id}`, name, latitude: lat, longitude: -3, category: "monument",
    description: `Facts about ${name}.`, source_url: null, importance: 0.5,
  });

  it("identifies a nearby article in the photo, caches it and hands it to the narration from its article", async () => {
    // Farther first: the candidates reach the model nearest first.
    wiki.searchNearbyPlaces.mockResolvedValue([nearby("Far Fountain", 40.002, 2), nearby("Near Statue", 40.0001, 1)]);
    runAiVisionPages.mockResolvedValue(JSON.stringify({ match: 2 }));
    const res = await photo({ sessionId: SESSION, image, lat: 40, lon: -3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ place: { id: "place-0", name: "Far Fountain" } });
    expect(wiki.searchNearbyPlaces).toHaveBeenCalledWith("es", 40, -3, 1000);
    const [, userPrompt, images, options] = runAiVisionPages.mock.calls[0];
    expect(userPrompt).toContain("1. Near Statue (monument)\n2. Far Fountain (monument)");
    expect(images).toEqual([image]);
    // A hanging model must not keep the group waiting a minute; a thinking one must not be cut off.
    expect(options).toEqual({ timeoutMs: 25_000, maxTokens: 4000 });
    expect(db.upserts[0][0]).toMatchObject({ external_place_id: "wikipedia:es:2", description: "Facts about Far Fountain." });
    // Nothing is told yet and the session is free for the narration request.
    expect(db.rpcCalls.map((c) => c.fn)).not.toContain("guide_publish_narration");
    expect(db.rpcCalls.map((c) => c.fn)).toContain("guide_release_generation");
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("tells only what the photo shows when no article matches, and shares it with everyone", async () => {
    runAiVisionPages.mockResolvedValue(JSON.stringify({ match: null, title: "A blue shop", text: longText }));
    const res = await photo({ sessionId: SESSION, image });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ audio: true });
    // No position: no lookup, no candidates.
    expect(wiki.searchNearbyPlaces).not.toHaveBeenCalled();
    expect(runAiVisionPages.mock.calls[0][1]).toContain("none");
    expect(runAiVisionPages.mock.calls[0][0]).toContain("ONLY what is visible");
    expect(db.uploads[0].bucket).toBe("guide-audio");
    const args = db.rpcCalls.find((c) => c.fn === "guide_publish_narration")?.args;
    expect(args).toMatchObject({ p_kind: "photo", p_place_id: null, p_title: "A blue shop", p_requested_by: "host" });
    expect(args?.p_audio_path).toBe(db.uploads[0].path);
  });

  it("looks up a recognised landmark that is not nearby on Wikipedia and narrates it from its article", async () => {
    wiki.searchNearbyPlaces.mockResolvedValue([nearby("Near Statue", 40.0001, 1)]);
    runAiVisionPages.mockResolvedValue(JSON.stringify({ match: null, landmark: "Auditorio de Tenerife", title: "A white wave", text: longText }));
    wiki.searchPlaceByName.mockResolvedValue(nearby("Auditorio de Tenerife", 28.456, 9));
    const res = await photo({ sessionId: SESSION, image, lat: 40, lon: -3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ place: { id: "place-0", name: "Auditorio de Tenerife" } });
    expect(wiki.searchPlaceByName).toHaveBeenCalledWith("es", "Auditorio de Tenerife");
    expect(db.upserts[0][0]).toMatchObject({ external_place_id: "wikipedia:es:9", description: "Facts about Auditorio de Tenerife." });
    // The visual description is dropped: the article tells the story.
    expect(db.rpcCalls.map((c) => c.fn)).not.toContain("guide_publish_narration");
    expect(db.rpcCalls.map((c) => c.fn)).toContain("guide_release_generation");
  });

  it("falls back to what the photo shows when the recognised landmark has no article", async () => {
    runAiVisionPages.mockResolvedValue(JSON.stringify({ match: null, landmark: "Some Unknown Hall", title: "A white wave", text: longText }));
    wiki.searchPlaceByName.mockResolvedValue(null);
    const res = await photo({ sessionId: SESSION, image });
    expect(res.status).toBe(200);
    expect(db.upserts).toHaveLength(0);
    expect(db.rpcCalls.find((c) => c.fn === "guide_publish_narration")?.args).toMatchObject({ p_kind: "photo", p_place_id: null, p_title: "A white wave" });
  });

  it("frees the session when the reply is unusable, including a match outside the candidates", async () => {
    wiki.searchNearbyPlaces.mockResolvedValue([nearby("Near Statue", 40.0001, 1)]);
    runAiVisionPages.mockResolvedValue(JSON.stringify({ match: 5 }));
    expect((await photo({ sessionId: SESSION, image, lat: 40, lon: -3 })).status).toBe(502);
    runAiVisionPages.mockRejectedValue(new Error("down"));
    expect((await photo({ sessionId: SESSION, image })).status).toBe(503);
    expect(db.rpcCalls.filter((c) => c.fn === "guide_release_generation")).toHaveLength(2);
    expect(db.upserts).toHaveLength(0);
  });

  it("is for the registered host of a live session, with a JPEG photo, one generation at a time", async () => {
    db.user = { id: "friend" };
    expect((await photo({ sessionId: SESSION, image })).status).toBe(403);
    db.user = { id: "host", is_anonymous: true };
    expect((await photo({ sessionId: SESSION, image })).status).toBe(401);
    db.user = { id: "host" };
    expect((await photo({ sessionId: SESSION, image: "data:image/png;base64,AAAA" })).status).toBe(400);
    expect((await photo({ sessionId: SESSION })).status).toBe(400);
    db.rpc.guide_claim_generation = { data: false, error: null };
    expect((await photo({ sessionId: SESSION, image })).status).toBe(409);
    expect(runAiVisionPages).not.toHaveBeenCalled();
  });
});
