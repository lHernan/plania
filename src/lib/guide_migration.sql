-- ============================================================
-- Migration: Tachao Guide (shared real-time AI tour guide)
-- ============================================================
-- Run once in the Supabase SQL Editor, after packing_items_migration.sql (is_trip_member).
-- Additive and idempotent: safe to run again. Also re-run ai_usage_migration.sql so
-- consume_ai_quota() knows the 'guide' bucket.
--
-- What it adds (odd/tasks/tachao-guide.md):
--   - guide_places: a shared cache of points of interest and the facts the guide may narrate,
--     taken from a citable source (Wikipedia). Written only by the server (service role).
--   - guide_sessions: one live guide per trip at a time. The host's device is the only source of
--     location; the session keeps the place the group is at and the next one, NEVER coordinates.
--     Playback is a shared clock: playback_started_at is the server time at which second 0 of
--     the current narration plays, so every device computes the same position.
--   - guide_participants: who joined a session, when they were last seen and when they left.
--     Leaving marks left_at instead of deleting the row: Realtime cannot apply RLS to deletes and
--     would broadcast the row's keys to every subscriber. Who is connected and listening right
--     now travels through Realtime presence, not this table.
--   - guide_narrations: each narration is generated once, stored with its MP3 in the PRIVATE
--     bucket 'guide-audio' at '<session id>/<narration id>.mp3', and shared by everyone. An
--     'intro' narration of a place may be reused by later sessions with the same language,
--     voice and personality (same file, no new AI or speech call). A 'photo' narration tells
--     what the host photographed when no nearby place matches it: no place, never reused.
--   - guide_events: an append-only log of what happened in a session.
--   - guide_favorites: stories a member saved.
--   - RPCs: the ONLY way to start, join, control and hand over a session. Only the host
--     controls; there are no INSERT/UPDATE/DELETE policies on sessions, participants,
--     narrations or events. guide_publish_narration is for the server (service role) only.
-- Every policy applies to signed-in users only (anonymous-auth guests use the authenticated
-- role); nothing is granted to the anon role.

-- 1. Tables ---------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS guide_places (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- '<source>:<lang>:<id>', e.g. 'wikipedia:es:12345'.
  external_place_id TEXT NOT NULL UNIQUE CHECK (char_length(external_place_id) BETWEEN 1 AND 200),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 300),
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  category TEXT CHECK (category IS NULL OR char_length(category) <= 300),
  description TEXT CHECK (description IS NULL OR char_length(description) <= 20000),
  source_url TEXT CHECK (source_url IS NULL OR char_length(source_url) <= 1000),
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS guide_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  host_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  language TEXT NOT NULL DEFAULT 'es' CHECK (language IN ('es', 'en')),
  voice TEXT NOT NULL DEFAULT 'coral' CHECK (voice IN ('alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer')),
  personality TEXT NOT NULL DEFAULT 'storyteller' CHECK (personality IN ('storyteller', 'historian', 'comedian')),
  mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'manual')),
  intensity TEXT NOT NULL DEFAULT 'normal' CHECK (intensity IN ('calm', 'normal', 'lively')),
  current_narration_id UUID,
  playback_started_at TIMESTAMPTZ,
  paused_position_ms INTEGER CHECK (paused_position_ms IS NULL OR paused_position_ms >= 0),
  current_place_id UUID REFERENCES guide_places(id) ON DELETE SET NULL,
  next_place_id UUID REFERENCES guide_places(id) ON DELETE SET NULL,
  next_place_distance_m INTEGER CHECK (next_place_distance_m IS NULL OR next_place_distance_m >= 0),
  host_activity TEXT NOT NULL DEFAULT 'locating' CHECK (host_activity IN ('locating', 'searching', 'listening', 'unavailable')),
  generating_until TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  CONSTRAINT guide_sessions_ended_at CHECK ((status = 'ended') = (ended_at IS NOT NULL))
);

-- One live guide per trip: two members starting at once get the same session.
CREATE UNIQUE INDEX IF NOT EXISTS guide_sessions_one_live_per_trip ON guide_sessions(trip_id) WHERE status <> 'ended';

CREATE TABLE IF NOT EXISTS guide_participants (
  session_id UUID NOT NULL REFERENCES guide_sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at TIMESTAMPTZ,
  PRIMARY KEY (session_id, user_id)
);
ALTER TABLE guide_participants ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS guide_narrations (
  id UUID PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES guide_sessions(id) ON DELETE CASCADE,
  place_id UUID REFERENCES guide_places(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CONSTRAINT guide_narrations_kind_check CHECK (kind IN ('intro', 'curious', 'more', 'photo')),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  narration_text TEXT NOT NULL CHECK (char_length(narration_text) BETWEEN 1 AND 6000),
  -- NULL when speech failed: the group still gets the transcript.
  audio_path TEXT CHECK (
    audio_path IS NULL
    OR audio_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp3$'
  ),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms > 0),
  sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
  language TEXT NOT NULL CHECK (language IN ('es', 'en')),
  voice TEXT NOT NULL,
  personality TEXT NOT NULL,
  requested_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, sequence_number)
);

-- Databases created before 'photo' existed: widen the kind check (it only accepts more values).
ALTER TABLE guide_narrations DROP CONSTRAINT IF EXISTS guide_narrations_kind_check;
ALTER TABLE guide_narrations ADD CONSTRAINT guide_narrations_kind_check CHECK (kind IN ('intro', 'curious', 'more', 'photo'));

CREATE INDEX IF NOT EXISTS idx_guide_narrations_reuse ON guide_narrations(place_id, language, voice, personality, kind);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'guide_sessions_current_narration_fk') THEN
    ALTER TABLE guide_sessions ADD CONSTRAINT guide_sessions_current_narration_fk
      FOREIGN KEY (current_narration_id) REFERENCES guide_narrations(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS guide_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES guide_sessions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'session_started', 'participant_joined', 'participant_left', 'paused', 'resumed', 'skipped',
    'narration_started', 'host_changed', 'settings_changed', 'session_ended'
  )),
  actor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_guide_events_session ON guide_events(session_id, created_at);

CREATE TABLE IF NOT EXISTS guide_favorites (
  narration_id UUID NOT NULL REFERENCES guide_narrations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (narration_id, user_id)
);

-- 2. Access helpers -------------------------------------------------------------------------

-- May the caller see this session? Any current member of its trip.
CREATE OR REPLACE FUNCTION can_see_guide_session(p_session_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM guide_sessions s
    WHERE s.id = p_session_id AND is_trip_member(s.trip_id, auth.uid())
  );
$$;

REVOKE ALL ON FUNCTION can_see_guide_session(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION can_see_guide_session(UUID) TO authenticated;

-- 3. Row level security ---------------------------------------------------------------------

ALTER TABLE guide_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE guide_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE guide_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE guide_narrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE guide_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE guide_favorites ENABLE ROW LEVEL SECURITY;

-- Places are public facts with their source; only the server writes them.
DROP POLICY IF EXISTS "guide_places_select" ON guide_places;
CREATE POLICY "guide_places_select" ON guide_places FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "guide_sessions_select" ON guide_sessions;
CREATE POLICY "guide_sessions_select" ON guide_sessions FOR SELECT TO authenticated
  USING (is_trip_member(trip_id, auth.uid()));

DROP POLICY IF EXISTS "guide_participants_select" ON guide_participants;
CREATE POLICY "guide_participants_select" ON guide_participants FOR SELECT TO authenticated
  USING (can_see_guide_session(session_id));

DROP POLICY IF EXISTS "guide_narrations_select" ON guide_narrations;
CREATE POLICY "guide_narrations_select" ON guide_narrations FOR SELECT TO authenticated
  USING (can_see_guide_session(session_id));

DROP POLICY IF EXISTS "guide_events_select" ON guide_events;
CREATE POLICY "guide_events_select" ON guide_events FOR SELECT TO authenticated
  USING (can_see_guide_session(session_id));

-- Favorites are private to each member, and only of narrations they can see.
DROP POLICY IF EXISTS "guide_favorites_select" ON guide_favorites;
CREATE POLICY "guide_favorites_select" ON guide_favorites FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS "guide_favorites_insert" ON guide_favorites;
CREATE POLICY "guide_favorites_insert" ON guide_favorites FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM guide_narrations n WHERE n.id = narration_id AND can_see_guide_session(n.session_id))
  );

DROP POLICY IF EXISTS "guide_favorites_delete" ON guide_favorites;
CREATE POLICY "guide_favorites_delete" ON guide_favorites FOR DELETE TO authenticated
  USING (user_id = auth.uid());

REVOKE ALL ON TABLE guide_places, guide_sessions, guide_participants, guide_narrations, guide_events, guide_favorites FROM anon;

-- 4. Session RPCs ---------------------------------------------------------------------------

-- The server clock, so every device can measure its own offset to it.
CREATE OR REPLACE FUNCTION guide_server_now()
RETURNS TIMESTAMPTZ
LANGUAGE sql
VOLATILE
AS $$
  SELECT clock_timestamp();
$$;

REVOKE ALL ON FUNCTION guide_server_now() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_server_now() TO authenticated;

CREATE OR REPLACE FUNCTION guide_log(p_session_id UUID, p_type TEXT, p_payload JSONB DEFAULT '{}'::jsonb)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO guide_events (session_id, event_type, actor_id, payload)
  VALUES (p_session_id, p_type, auth.uid(), COALESCE(p_payload, '{}'::jsonb));
$$;

REVOKE ALL ON FUNCTION guide_log(UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

-- Starts the trip's guide with the caller as host, or raises guide_session_exists when one is
-- already live (the caller then joins that one).
CREATE OR REPLACE FUNCTION guide_start_session(
  p_trip_id UUID, p_language TEXT, p_voice TEXT, p_personality TEXT, p_mode TEXT, p_intensity TEXT
)
RETURNS guide_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session guide_sessions;
BEGIN
  IF v_uid IS NULL OR NOT is_trip_member(p_trip_id, v_uid) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;

  BEGIN
    INSERT INTO guide_sessions (trip_id, host_user_id, language, voice, personality, mode, intensity)
    VALUES (p_trip_id, v_uid, p_language, p_voice, p_personality, p_mode, p_intensity)
    RETURNING * INTO v_session;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'guide_session_exists' USING ERRCODE = 'P0001';
  END;

  INSERT INTO guide_participants (session_id, user_id) VALUES (v_session.id, v_uid);
  PERFORM guide_log(v_session.id, 'session_started', jsonb_build_object('language', p_language, 'mode', p_mode));
  RETURN v_session;
END;
$$;

REVOKE ALL ON FUNCTION guide_start_session(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_start_session(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- Joins a live session (again after a reconnection: only last_seen_at moves; after leaving,
-- left_at clears).
CREATE OR REPLACE FUNCTION guide_join_session(p_session_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_trip UUID;
  v_new BOOLEAN;
  v_was_gone BOOLEAN;
BEGIN
  SELECT trip_id INTO v_trip FROM guide_sessions WHERE id = p_session_id AND status <> 'ended';
  IF v_trip IS NULL OR v_uid IS NULL OR NOT is_trip_member(v_trip, v_uid) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT left_at IS NOT NULL INTO v_was_gone FROM guide_participants
  WHERE session_id = p_session_id AND user_id = v_uid;
  INSERT INTO guide_participants (session_id, user_id) VALUES (p_session_id, v_uid)
  ON CONFLICT (session_id, user_id) DO UPDATE SET last_seen_at = NOW(), left_at = NULL
  RETURNING (xmax = 0) INTO v_new;
  IF v_new OR v_was_gone THEN
    PERFORM guide_log(p_session_id, 'participant_joined');
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION guide_join_session(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_join_session(UUID) TO authenticated;

-- Leaves a session. The host ends it instead (or another member takes over).
CREATE OR REPLACE FUNCTION guide_leave_session(p_session_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_host UUID;
BEGIN
  SELECT host_user_id INTO v_host FROM guide_sessions WHERE id = p_session_id;
  IF v_host IS NULL OR v_uid IS NULL THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_host = v_uid THEN
    RAISE EXCEPTION 'guide_host_must_end' USING ERRCODE = 'P0001';
  END IF;
  UPDATE guide_participants SET left_at = NOW() WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL;
  IF FOUND THEN
    PERFORM guide_log(p_session_id, 'participant_left');
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION guide_leave_session(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_leave_session(UUID) TO authenticated;

-- Host controls: 'pause', 'resume', 'skip', 'end'. p_expected_version (optional) refuses a
-- command sent from a stale screen with guide_stale_state. Resuming starts again one second
-- ahead so every device has time to get there.
CREATE OR REPLACE FUNCTION guide_control(p_session_id UUID, p_action TEXT, p_expected_version INTEGER DEFAULT NULL)
RETURNS guide_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session guide_sessions;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  SELECT * INTO v_session FROM guide_sessions WHERE id = p_session_id FOR UPDATE;
  IF v_session.id IS NULL OR v_uid IS NULL OR NOT is_trip_member(v_session.trip_id, v_uid) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_session.host_user_id <> v_uid THEN
    RAISE EXCEPTION 'guide_not_host' USING ERRCODE = '42501';
  END IF;
  IF v_session.status = 'ended' THEN
    RAISE EXCEPTION 'guide_session_ended' USING ERRCODE = 'P0001';
  END IF;
  IF p_expected_version IS NOT NULL AND p_expected_version <> v_session.version THEN
    RAISE EXCEPTION 'guide_stale_state' USING ERRCODE = 'P0001';
  END IF;

  IF p_action = 'pause' THEN
    IF v_session.status = 'active' THEN
      UPDATE guide_sessions SET
        status = 'paused',
        paused_position_ms = CASE WHEN playback_started_at IS NULL THEN NULL
          ELSE GREATEST(0, floor(extract(epoch FROM (v_now - playback_started_at)) * 1000))::INTEGER END,
        version = version + 1
      WHERE id = p_session_id RETURNING * INTO v_session;
      PERFORM guide_log(p_session_id, 'paused');
    END IF;
  ELSIF p_action = 'resume' THEN
    IF v_session.status = 'paused' THEN
      UPDATE guide_sessions SET
        status = 'active',
        playback_started_at = CASE WHEN paused_position_ms IS NULL THEN playback_started_at
          ELSE v_now + interval '1 second' - make_interval(secs => paused_position_ms / 1000.0) END,
        paused_position_ms = NULL,
        version = version + 1
      WHERE id = p_session_id RETURNING * INTO v_session;
      PERFORM guide_log(p_session_id, 'resumed');
    END IF;
  ELSIF p_action = 'restart' THEN
    -- The current story again from second 0 for everyone (after it finished, or from a pause).
    IF v_session.current_narration_id IS NOT NULL THEN
      UPDATE guide_sessions SET
        status = 'active',
        playback_started_at = v_now + interval '1 second',
        paused_position_ms = NULL,
        version = version + 1
      WHERE id = p_session_id RETURNING * INTO v_session;
      PERFORM guide_log(p_session_id, 'resumed');
    END IF;
  ELSIF p_action = 'skip' THEN
    UPDATE guide_sessions SET
      current_narration_id = NULL, playback_started_at = NULL, paused_position_ms = NULL,
      version = version + 1
    WHERE id = p_session_id RETURNING * INTO v_session;
    PERFORM guide_log(p_session_id, 'skipped');
  ELSIF p_action = 'end' THEN
    UPDATE guide_sessions SET
      status = 'ended', ended_at = v_now, current_narration_id = NULL, playback_started_at = NULL,
      paused_position_ms = NULL, generating_until = NULL, version = version + 1
    WHERE id = p_session_id RETURNING * INTO v_session;
    PERFORM guide_log(p_session_id, 'session_ended');
  ELSE
    RAISE EXCEPTION 'guide_invalid_action' USING ERRCODE = '22023';
  END IF;

  RETURN v_session;
END;
$$;

REVOKE ALL ON FUNCTION guide_control(UUID, TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_control(UUID, TEXT, INTEGER) TO authenticated;

-- Host settings: language, voice, personality, mode and intensity (the CHECKs validate them).
CREATE OR REPLACE FUNCTION guide_update_settings(
  p_session_id UUID, p_language TEXT, p_voice TEXT, p_personality TEXT, p_mode TEXT, p_intensity TEXT
)
RETURNS guide_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session guide_sessions;
BEGIN
  SELECT * INTO v_session FROM guide_sessions WHERE id = p_session_id FOR UPDATE;
  IF v_session.id IS NULL OR v_uid IS NULL OR NOT is_trip_member(v_session.trip_id, v_uid) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_session.host_user_id <> v_uid THEN
    RAISE EXCEPTION 'guide_not_host' USING ERRCODE = '42501';
  END IF;
  IF v_session.status = 'ended' THEN
    RAISE EXCEPTION 'guide_session_ended' USING ERRCODE = 'P0001';
  END IF;

  UPDATE guide_sessions SET
    language = p_language, voice = p_voice, personality = p_personality, mode = p_mode,
    intensity = p_intensity, version = version + 1
  WHERE id = p_session_id RETURNING * INTO v_session;
  PERFORM guide_log(p_session_id, 'settings_changed', jsonb_build_object(
    'language', p_language, 'voice', p_voice, 'personality', p_personality, 'mode', p_mode, 'intensity', p_intensity
  ));
  RETURN v_session;
END;
$$;

REVOKE ALL ON FUNCTION guide_update_settings(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_update_settings(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- Every participant says it is still there; the host also shares what its device sees: the
-- place the group is at, the next one and how far it is (never coordinates). The session row
-- only changes when that state changes, so realtime is not flooded by heartbeats.
CREATE OR REPLACE FUNCTION guide_heartbeat(
  p_session_id UUID, p_activity TEXT DEFAULT NULL, p_current_place UUID DEFAULT NULL,
  p_next_place UUID DEFAULT NULL, p_next_distance_m INTEGER DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session guide_sessions;
BEGIN
  SELECT * INTO v_session FROM guide_sessions WHERE id = p_session_id AND status <> 'ended';
  IF v_session.id IS NULL OR v_uid IS NULL OR NOT is_trip_member(v_session.trip_id, v_uid) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;

  UPDATE guide_participants SET last_seen_at = NOW() WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'guide_not_joined' USING ERRCODE = 'P0001';
  END IF;

  IF v_session.host_user_id = v_uid AND p_activity IS NOT NULL THEN
    UPDATE guide_sessions SET
      host_activity = p_activity,
      current_place_id = p_current_place,
      next_place_id = p_next_place,
      next_place_distance_m = p_next_distance_m
    WHERE id = p_session_id
      AND (host_activity, current_place_id, next_place_id, next_place_distance_m)
        IS DISTINCT FROM (p_activity, p_current_place, p_next_place, p_next_distance_m);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION guide_heartbeat(UUID, TEXT, UUID, UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_heartbeat(UUID, TEXT, UUID, UUID, INTEGER) TO authenticated;

-- A participant takes the host role when the host left the trip or has not been seen for
-- 90 seconds. The row lock makes two members asking at once end with exactly one host.
CREATE OR REPLACE FUNCTION guide_take_over(p_session_id UUID)
RETURNS guide_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session guide_sessions;
  v_host_seen TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_session FROM guide_sessions WHERE id = p_session_id AND status <> 'ended' FOR UPDATE;
  IF v_session.id IS NULL OR v_uid IS NULL OR NOT is_trip_member(v_session.trip_id, v_uid)
    OR NOT EXISTS (SELECT 1 FROM guide_participants WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_session.host_user_id = v_uid THEN
    RETURN v_session;
  END IF;

  SELECT last_seen_at INTO v_host_seen FROM guide_participants
  WHERE session_id = p_session_id AND user_id = v_session.host_user_id;
  IF is_trip_member(v_session.trip_id, v_session.host_user_id)
    AND v_host_seen IS NOT NULL AND v_host_seen > NOW() - interval '90 seconds' THEN
    RAISE EXCEPTION 'guide_host_active' USING ERRCODE = 'P0001';
  END IF;

  UPDATE guide_participants SET last_seen_at = NOW() WHERE session_id = p_session_id AND user_id = v_uid;
  UPDATE guide_sessions SET host_user_id = v_uid, host_activity = 'locating', version = version + 1
  WHERE id = p_session_id RETURNING * INTO v_session;
  PERFORM guide_log(p_session_id, 'host_changed');
  RETURN v_session;
END;
$$;

REVOKE ALL ON FUNCTION guide_take_over(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_take_over(UUID) TO authenticated;

-- Reserves the session for one narration at a time (75 s), so two requests never pay for two
-- generations, and enforces the per-session limit (keep in sync with GUIDE_SESSION_NARRATION_LIMIT
-- in src/lib/guide/types.ts; a test compares them). Returns false while another one runs.
CREATE OR REPLACE FUNCTION guide_claim_generation(p_session_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_session guide_sessions;
BEGIN
  SELECT * INTO v_session FROM guide_sessions WHERE id = p_session_id AND status <> 'ended' FOR UPDATE;
  IF v_session.id IS NULL OR v_uid IS NULL OR NOT is_trip_member(v_session.trip_id, v_uid)
    OR NOT EXISTS (SELECT 1 FROM guide_participants WHERE session_id = p_session_id AND user_id = v_uid AND left_at IS NULL) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM guide_narrations WHERE session_id = p_session_id) >= 60 THEN
    RAISE EXCEPTION 'guide_session_limit' USING ERRCODE = 'P0001';
  END IF;
  IF v_session.generating_until IS NOT NULL AND v_session.generating_until > NOW() THEN
    RETURN FALSE;
  END IF;
  UPDATE guide_sessions SET generating_until = NOW() + interval '75 seconds' WHERE id = p_session_id;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION guide_claim_generation(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_claim_generation(UUID) TO authenticated;

-- Frees the reservation after a failed generation.
CREATE OR REPLACE FUNCTION guide_release_generation(p_session_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT can_see_guide_session(p_session_id) THEN
    RAISE EXCEPTION 'guide_forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE guide_sessions SET generating_until = NULL WHERE id = p_session_id;
END;
$$;

REVOKE ALL ON FUNCTION guide_release_generation(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION guide_release_generation(UUID) TO authenticated;

-- Server only (service role): stores a generated narration and makes it the current one for
-- everybody, starting p_lead_ms from now so every device can load the audio first.
CREATE OR REPLACE FUNCTION guide_publish_narration(
  p_session_id UUID, p_narration_id UUID, p_place_id UUID, p_kind TEXT, p_title TEXT, p_text TEXT,
  p_audio_path TEXT, p_duration_ms INTEGER, p_requested_by UUID, p_lead_ms INTEGER
)
RETURNS guide_narrations
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_session guide_sessions;
  v_narration guide_narrations;
  v_seq INTEGER;
BEGIN
  SELECT * INTO v_session FROM guide_sessions WHERE id = p_session_id FOR UPDATE;
  IF v_session.id IS NULL OR v_session.status = 'ended' THEN
    RAISE EXCEPTION 'guide_session_ended' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(MAX(sequence_number), 0) + 1 INTO v_seq FROM guide_narrations WHERE session_id = p_session_id;
  INSERT INTO guide_narrations (
    id, session_id, place_id, kind, title, narration_text, audio_path, duration_ms, sequence_number,
    language, voice, personality, requested_by
  ) VALUES (
    p_narration_id, p_session_id, p_place_id, p_kind, p_title, p_text, p_audio_path, p_duration_ms, v_seq,
    v_session.language, v_session.voice, v_session.personality, p_requested_by
  ) RETURNING * INTO v_narration;

  UPDATE guide_sessions SET
    current_narration_id = v_narration.id,
    playback_started_at = clock_timestamp() + make_interval(secs => GREATEST(0, LEAST(p_lead_ms, 10000)) / 1000.0),
    paused_position_ms = NULL,
    status = 'active',
    generating_until = NULL,
    version = version + 1
  WHERE id = p_session_id;

  INSERT INTO guide_events (session_id, event_type, actor_id, payload)
  VALUES (p_session_id, 'narration_started', p_requested_by, jsonb_build_object('narration_id', v_narration.id, 'kind', p_kind));
  RETURN v_narration;
END;
$$;

REVOKE ALL ON FUNCTION guide_publish_narration(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION guide_publish_narration(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, INTEGER) TO service_role;

-- 5. Storage --------------------------------------------------------------------------------

-- Private bucket for the narrations' MP3 (written only by the server).
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('guide-audio', 'guide-audio', false, 5242880, ARRAY['audio/mpeg'])
ON CONFLICT (id) DO UPDATE SET public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- May the caller play this file? When a narration they can see points to it (a reused
-- narration points to the file of the session that first generated it).
CREATE OR REPLACE FUNCTION can_read_guide_audio(p_name TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM guide_narrations n
    WHERE n.audio_path = p_name AND can_see_guide_session(n.session_id)
  );
$$;

REVOKE ALL ON FUNCTION can_read_guide_audio(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION can_read_guide_audio(TEXT) TO authenticated;

DROP POLICY IF EXISTS "guide_audio_select" ON storage.objects;
CREATE POLICY "guide_audio_select" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'guide-audio' AND can_read_guide_audio(name));

-- 6. Realtime -------------------------------------------------------------------------------

DO $$
DECLARE
  v_table TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    RETURN;
  END IF;
  FOREACH v_table IN ARRAY ARRAY['guide_sessions', 'guide_narrations', 'guide_participants'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = v_table
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_table);
    END IF;
  END LOOP;
END $$;
