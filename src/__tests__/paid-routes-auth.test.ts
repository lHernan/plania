import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getUser = vi.fn();
vi.mock("@/lib/supabase-server", () => ({
  getAuthClient: () => ({ auth: { getUser } }),
}));

import { GET as geocodeGET, POST as geocodePOST } from "@/app/api/geocode/route";
import { POST as nearbyPOST } from "@/app/api/places/nearby/route";

const fetchMock = vi.fn();

const json = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
const calls = {
  "POST /api/geocode": () => geocodePOST(new Request("http://localhost/api/geocode", json({ locations: ["Sagrada Familia"], city: "Barcelona" }))),
  "GET /api/geocode": () => geocodeGET(new Request("http://localhost/api/geocode?lat=41.39&lng=2.17")),
  "POST /api/places/nearby": () => nearbyPOST(new Request("http://localhost/api/places/nearby", json({ lat: 28.68, lon: -17.76 }))),
};

describe("Geoapify routes need a session", () => {
  beforeEach(() => {
    vi.stubEnv("GEOAPIFY_API_KEY", "geo-key");
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ results: [], features: [] })));
    vi.stubGlobal("fetch", fetchMock);
    getUser.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  for (const [name, call] of Object.entries(calls)) {
    it(`${name} answers 401 without a session and never calls Geoapify`, async () => {
      getUser.mockResolvedValue({ data: { user: null }, error: { message: "Auth session missing!" } });
      const res = await call();
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${name} still serves guests with an anonymous session`, async () => {
      getUser.mockResolvedValue({ data: { user: { id: "guest", is_anonymous: true } }, error: null });
      const res = await call();
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalled();
    });
  }
});
