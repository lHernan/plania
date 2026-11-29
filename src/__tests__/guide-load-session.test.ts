import { beforeEach, describe, expect, it, vi } from "vitest";

// Records the filters of each query, so the test sees what the client asks the database for.
const calls: Record<string, Array<[string, ...unknown[]]>> = {};
const rows: Record<string, unknown> = {
  guide_sessions: { id: "s1", trip_id: "t1", status: "active" },
  guide_narrations: [],
  guide_participants: [{ session_id: "s1", user_id: "u1", left_at: null }],
};

function query(table: string) {
  calls[table] = [];
  const result = { data: rows[table], error: null };
  const chain: Record<string, unknown> = {
    then: (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve),
    maybeSingle: async () => result,
  };
  for (const method of ["select", "eq", "neq", "is", "order"]) {
    chain[method] = (...args: unknown[]) => {
      calls[table].push([method, ...args]);
      return chain;
    };
  }
  return chain;
}

vi.mock("@/lib/supabase", () => ({ supabase: { from: (table: string) => query(table) } }));

import { loadLiveSession } from "@/lib/guide/client";

describe("loadLiveSession", () => {
  beforeEach(() => {
    for (const key of Object.keys(calls)) delete calls[key];
  });

  it("lists only participants who have not left the session", async () => {
    const result = await loadLiveSession("t1");
    expect(result.ok).toBe(true);
    expect(calls.guide_participants).toContainEqual(["eq", "session_id", "s1"]);
    expect(calls.guide_participants).toContainEqual(["is", "left_at", null]);
    expect(result.ok && result.data.participants).toEqual(rows.guide_participants);
  });
});
