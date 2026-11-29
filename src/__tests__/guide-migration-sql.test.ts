import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GUIDE_LANGUAGES, GUIDE_PERSONALITIES, GUIDE_SESSION_NARRATION_LIMIT, GUIDE_VOICES, NARRATION_KINDS } from "@/lib/guide/types";

// SQL cannot run here: these checks pin the invariants of the hand-run migration as text.
const sql = readFileSync(path.resolve(__dirname, "../lib/guide_migration.sql"), "utf8")
  .replace(/\s+/g, " ")
  .replace(/\( /g, "(")
  .replace(/ \)/g, ")");

function fn(name: string) {
  const match = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION ${name}\\((.*?)\\$\\$;`));
  expect(match, name).not.toBeNull();
  return match![1];
}

describe("guide migration", () => {
  it("keeps one live session per trip", () => {
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS guide_sessions_one_live_per_trip ON guide_sessions(trip_id) WHERE status <> 'ended';");
    expect(fn("guide_start_session")).toContain("EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'guide_session_exists'");
  });

  it("never stores coordinates of the group, only places", () => {
    const session = sql.match(/CREATE TABLE IF NOT EXISTS guide_sessions \((.*?)\);/)![1];
    expect(session).not.toMatch(/latitude|longitude|\blat\b|\blon\b/);
    expect(session).toContain("current_place_id UUID REFERENCES guide_places(id)");
    expect(fn("guide_heartbeat")).not.toMatch(/latitude|longitude/);
  });

  it("lets members read sessions, participants, narrations and events, with no write policies", () => {
    expect(sql).toContain('CREATE POLICY "guide_sessions_select" ON guide_sessions FOR SELECT TO authenticated USING (is_trip_member(trip_id, auth.uid()));');
    for (const table of ["guide_participants", "guide_narrations", "guide_events"]) {
      expect(sql).toContain(`CREATE POLICY "${table}_select" ON ${table} FOR SELECT TO authenticated USING (can_see_guide_session(session_id));`);
      expect(sql).not.toMatch(new RegExp(`ON ${table} FOR (INSERT|UPDATE|DELETE|ALL)`));
    }
    expect(sql).not.toMatch(/ON guide_sessions FOR (INSERT|UPDATE|DELETE|ALL)/);
    expect(sql).not.toMatch(/ON guide_places FOR (INSERT|UPDATE|DELETE|ALL)/);
    expect(sql).not.toMatch(/GRANT [^;]* TO anon\b/);
  });

  it("keeps favorites private to their owner", () => {
    expect(sql).toContain('CREATE POLICY "guide_favorites_select" ON guide_favorites FOR SELECT TO authenticated USING (user_id = auth.uid());');
    expect(sql).toMatch(/"guide_favorites_insert" ON guide_favorites FOR INSERT TO authenticated WITH CHECK \(user_id = auth\.uid\(\) AND EXISTS/);
  });

  it("lets only the host control and change settings, refusing stale screens", () => {
    for (const name of ["guide_control", "guide_update_settings"]) {
      const body = fn(name);
      expect(body).toContain("FOR UPDATE");
      expect(body).toContain("IF v_session.host_user_id <> v_uid THEN RAISE EXCEPTION 'guide_not_host'");
      expect(body).toContain("NOT is_trip_member(v_session.trip_id, v_uid)");
    }
    expect(fn("guide_control")).toContain("p_expected_version <> v_session.version THEN RAISE EXCEPTION 'guide_stale_state'");
  });

  it("pauses at the current position and resumes from it on the shared clock", () => {
    const body = fn("guide_control");
    expect(body).toContain("paused_position_ms = CASE WHEN playback_started_at IS NULL THEN NULL ELSE GREATEST(0, floor(extract(epoch FROM (v_now - playback_started_at)) * 1000))::INTEGER END");
    expect(body).toContain("playback_started_at = CASE WHEN paused_position_ms IS NULL THEN playback_started_at ELSE v_now + interval '1 second' - make_interval(secs => paused_position_ms / 1000.0) END");
  });

  it("restarts the current story from second 0 for everyone, also after it finished", () => {
    const body = fn("guide_control");
    const restart = body.slice(body.indexOf("ELSIF p_action = 'restart'"), body.indexOf("ELSIF p_action = 'skip'"));
    expect(restart).toContain("IF v_session.current_narration_id IS NOT NULL THEN UPDATE guide_sessions SET status = 'active', playback_started_at = v_now + interval '1 second', paused_position_ms = NULL, version = version + 1");
  });

  it("marks a participant who leaves instead of deleting the row, so realtime never broadcasts a delete", () => {
    expect(sql).not.toMatch(/DELETE FROM guide_participants/);
    expect(sql).toContain("ALTER TABLE guide_participants ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ;");
    expect(fn("guide_leave_session")).toContain("UPDATE guide_participants SET left_at = NOW() WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL;");
    expect(fn("guide_join_session")).toContain("ON CONFLICT (session_id, user_id) DO UPDATE SET last_seen_at = NOW(), left_at = NULL");
    expect(fn("guide_heartbeat")).toContain("WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL;");
    for (const name of ["guide_take_over", "guide_claim_generation"]) {
      expect(fn(name), name).toContain("SELECT 1 FROM guide_participants WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL");
    }
  });

  it("hands the host role over only when the host left the trip or went silent", () => {
    const body = fn("guide_take_over");
    expect(body).toContain("FOR UPDATE");
    expect(body).toContain("v_host_seen > NOW() - interval '90 seconds' THEN RAISE EXCEPTION 'guide_host_active'");
    expect(body).toContain("is_trip_member(v_session.trip_id, v_session.host_user_id)");
  });

  it("generates one narration at a time and at most the session limit", () => {
    const body = fn("guide_claim_generation");
    expect(body).toContain(`>= ${GUIDE_SESSION_NARRATION_LIMIT} THEN RAISE EXCEPTION 'guide_session_limit'`);
    expect(body).toContain("v_session.generating_until > NOW() THEN RETURN FALSE");
  });

  it("publishes narrations from the server only", () => {
    expect(sql).toContain("REVOKE ALL ON FUNCTION guide_publish_narration(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, INTEGER) FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION guide_publish_narration(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, INTEGER) TO service_role;");
    expect(fn("guide_publish_narration")).toContain("SELECT COALESCE(MAX(sequence_number), 0) + 1 INTO v_seq");
    expect(sql).toContain("REVOKE ALL ON FUNCTION guide_log(UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;");
  });

  it("serves audio from a private bucket to members of a session that uses it", () => {
    expect(sql).toContain("VALUES ('guide-audio', 'guide-audio', false, 5242880, ARRAY['audio/mpeg'])");
    expect(sql).toContain("USING (bucket_id = 'guide-audio' AND can_read_guide_audio(name));");
    expect(sql).not.toMatch(/ON storage\.objects FOR (INSERT|UPDATE|DELETE)[^;]*guide-audio/);
  });

  it("matches the value lists of the app", () => {
    expect(sql).toContain(`language IN (${GUIDE_LANGUAGES.map((l) => `'${l}'`).join(", ")})`);
    const voices = sql.match(/voice TEXT NOT NULL DEFAULT 'coral' CHECK \(voice IN \(([^)]*)\)\)/)![1];
    expect(new Set(voices.replace(/'/g, "").split(", "))).toEqual(new Set(GUIDE_VOICES));
    expect(sql).toContain(`personality IN (${GUIDE_PERSONALITIES.map((p) => `'${p}'`).join(", ")})`);
    const kinds = `kind IN (${[...NARRATION_KINDS, "photo"].map((k) => `'${k}'`).join(", ")})`;
    expect(sql).toContain(`CHECK (${kinds})`);
    // Existing databases get the widened check too, not only new tables.
    expect(sql).toContain(`ADD CONSTRAINT guide_narrations_kind_check CHECK (${kinds})`);
  });

  it("publishes sessions, narrations and participants to realtime", () => {
    expect(sql).toContain("FOREACH v_table IN ARRAY ARRAY['guide_sessions', 'guide_narrations', 'guide_participants'] LOOP");
  });
});
