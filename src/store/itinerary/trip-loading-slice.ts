import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { loadShoppingItems } from "@/lib/shopping/db";
import { loadTripPacking } from "@/lib/packing-sync";
import { loadTripMemories } from "@/lib/memories-sync";
import { loadActivityParticipants, withParticipants } from "@/lib/activity-participants";
import { getCurrentDateString, resolveTripSelection } from "@/lib/trip-selection";
import { countPendingOfflineMutations, loadOfflineTripCache, saveOfflineTripCache } from "@/lib/offline-state";
import type { TripPlan } from "@/lib/types";
import { getCurrentTripDateTime } from "@/lib/travel-context";
import { tripTimeZone } from "@/lib/day-genius/context";
import { isTripUndated } from "@/lib/trip-undated";
import { type ActivityFileDb, type ActivityDb, type TripDb, type TripDayDb, type ReservationDb, buildTripSummaryFromPlan, normalizeTripPlan, buildTripPlan, buildTripSummaryFromDb, sortTripSummariesForUi } from "@/store/itinerary/mapping";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";
import { setShoppingTableMissing } from "@/store/itinerary/shopping-sync";

/** `error` when a requested trip could not be loaded and is not cached on this device. */
export const TRIP_UNAVAILABLE_ERROR = "trip_unavailable";

/** How often the copies of every listed trip on this device are refreshed. */
const ALL_TRIPS_CACHE_INTERVAL_MS = 15 * 60_000;

type TripLoadingActions = Pick<Store, "fetchAllTrips" | "fetchActiveTrip" | "switchTrip" | "clearData">;

export function createTripLoadingActions({ set, get, persistCacheFromState, queueCacheWrite }: StoreKernel): TripLoadingActions {
  // The day that is today where the trip happens (its time zone, else the device's), not in UTC.
  // An undated trip has no today: its day dates are placeholders.
  const findTripToday = (plan: TripPlan) => {
    if (isTripUndated(plan)) return undefined;
    const today = getCurrentTripDateTime(new Date(), tripTimeZone(plan, Intl.DateTimeFormat().resolvedOptions().timeZone)).date;
    return plan.days.find((day) => day.date === today);
  };

  const hydrateFromCache = async (tripId?: string) => {
    const userId = getCurrentUserId();
    if (!userId) {
      set({
        trips: [],
        activeTrip: null,
        activeDayId: "",
        loading: false,
        hasFetched: true,
        error: null,
      });
      return;
    }

    const cache = await loadOfflineTripCache(userId);
    if (!cache) {
      set({
        trips: [],
        activeTrip: null,
        activeDayId: "",
        loading: false,
        hasFetched: true,
        error: null,
      });
      return;
    }

    // A requested trip (a URL) that is not cached falls back to the latest cached one, like online.
    const requestedTripId = tripId && cache.tripPlans[tripId] ? tripId : undefined;
    const resolvedTripId = requestedTripId ?? cache.latestTripId ?? cache.trips[0]?.id ?? null;
    const cachedTrip = resolvedTripId && cache.tripPlans[resolvedTripId]
      ? normalizeTripPlan(cache.tripPlans[resolvedTripId])
      : null;
    const currentActiveDayId = get().activeDayId;
    const todayDay = cachedTrip ? findTripToday(cachedTrip) : undefined;

    const nextActiveDayId = cachedTrip?.days.some((day) => day.id === currentActiveDayId)
      ? currentActiveDayId
      : todayDay?.id ?? cachedTrip?.days[0]?.id ?? "";

    set({
      trips: cache.trips,
      activeTrip: cachedTrip,
      activeDayId: nextActiveDayId,
      loading: false,
      hasFetched: true,
      error: null,
    });
  };

  /** One trip with everything it shows (days, activities, packing, shopping, memories), ready to open or to cache. */
  const loadTripPlan = async (trip: TripDb, userId: string | null) => {
    const results = await Promise.all([
      supabase.from("trip_days").select("*").eq("trip_id", trip.id).order("date", { ascending: true }),
      supabase.from("activities").select("*").eq("trip_id", trip.id).order("sort_order", { ascending: true }),
      supabase.from("critical_reservations").select("*").eq("trip_id", trip.id),
      supabase.from("activity_files").select("*").eq("trip_id", trip.id),
    ]);
    // supabase-js returns a failed request as an error, not a throw: without this a dropped
    // connection would read as an empty trip and replace the saved copy.
    const failed = results.find((result) => result.error);
    if (failed) throw failed.error;
    const [{ data: days }, { data: activities }, { data: reservations }, { data: files }] = results;

    const baseTripPlan = buildTripPlan(
      trip,
      (days ?? []) as TripDayDb[],
      (activities ?? []) as ActivityDb[],
      (reservations ?? []) as ReservationDb[],
      (files ?? []) as ActivityFileDb[]
    );
    const cachedTrip = userId ? (await loadOfflineTripCache(userId))?.tripPlans?.[baseTripPlan.id] : null;
    // Never throws: without the table (migration not applied) every activity stays shared.
    const participants = await loadActivityParticipants(supabase as never, baseTripPlan.id);
    baseTripPlan.days = withParticipants(baseTripPlan.days, participants, cachedTrip?.days);
    const packing = await loadTripPacking({
      client: supabase as never,
      tripId: baseTripPlan.id,
      userId,
      tripOwnerId: trip.user_id,
      cached: cachedTrip?.packing,
    });
    const shopping = await loadShoppingItems({
      client: supabase as never,
      tripId: baseTripPlan.id,
      cachedItems: cachedTrip?.shoppingItems ?? [],
      // Only the owner uploads the items that lived on this device before the sync existed.
      canUpload: Boolean(userId) && trip.user_id === userId,
    });
    // Never throws: a missing table or a failed query must not stop the trip from opening.
    const memories = await loadTripMemories({ client: supabase as never, tripId: baseTripPlan.id, cached: cachedTrip?.memories });
    const tripPlan: TripPlan = normalizeTripPlan({
      ...baseTripPlan,
      shoppingItems: shopping.items,
      ignoredShoppingSuggestionKeys: cachedTrip?.ignoredShoppingSuggestionKeys ?? [],
      packing,
      memories: memories.memories,
    });
    return { tripPlan, shoppingRemote: shopping.remote };
  };

  let allTripsCachedAt = 0;

  /**
   * Saves every listed trip on this device, not only the open one, so any of them opens without a
   * connection or a working session. Skipped while edits wait to sync: a server copy would hide
   * them in the cache until they are sent.
   */
  const cacheAllTrips = async (tripRows: TripDb[]) => {
    try {
      const userId = getCurrentUserId();
      if (!userId || !isOnline() || Date.now() - allTripsCachedAt < ALL_TRIPS_CACHE_INTERVAL_MS) return;
      if ((await countPendingOfflineMutations()) > 0) return;
      allTripsCachedAt = Date.now();

      // One trip at a time keeps the load on the database and the device low.
      for (const row of tripRows) {
        if (getCurrentUserId() !== userId || !isOnline()) return;
        // The open trip is saved by every change made to it.
        if (row.id === get().activeTrip?.id) continue;
        try {
          const { tripPlan } = await loadTripPlan(row, userId);
          await queueCacheWrite(async () => {
            // Signed out or deleted meanwhile: nothing to keep. Opened meanwhile: its own saves are newer.
            if (getCurrentUserId() !== userId || !get().trips.some((summary) => summary.id === tripPlan.id)) return;
            if (tripPlan.id === get().activeTrip?.id) return;
            const cache = await loadOfflineTripCache(userId);
            await saveOfflineTripCache(userId, {
              trips: cache?.trips ?? get().trips,
              tripPlans: { ...(cache?.tripPlans ?? {}), [tripPlan.id]: tripPlan },
              latestTripId: cache?.latestTripId ?? null,
              cachedAt: Date.now(),
            });
          });
        } catch (error) {
          console.error("Plania: caching trip failed", row.id, error);
        }
      }
    } catch (error) {
      console.error("Plania: caching trips failed", error);
    }
  };

    /**
     * `sessionRefreshed`: the session was already refreshed for this trip. `requestedTripId`: the
     * trip a URL asked for, when this call is the selection standing in for it.
     */
    const fetchFreshTrip = async (tripId?: string, options: { sessionRefreshed?: boolean; requestedTripId?: string } = {}): Promise<void> => {
      const userId = getCurrentUserId();
    let tripQuery = supabase.from("trips").select("*");
    if (tripId) {
      tripQuery = tripQuery.eq("id", tripId);
    } else if (userId) {
      tripQuery = tripQuery.eq("user_id", userId);
    }

    const { data: ownTrips, error } = await tripQuery;
    if (error) throw error;
    let trips = ownTrips;
    if (!tripId && userId && (!trips || trips.length === 0)) {
      // An account with no trips of its own opens the ones shared with it. Only trip_shares
      // counts: RLS would also let it read trips that merely have an open share link.
      const { data: shares, error: sharesError } = await supabase.from("trip_shares").select("trip_id").eq("shared_with", userId);
      if (sharesError) throw sharesError;
      const sharedIds = (shares ?? []).map((share) => String((share as { trip_id: string }).trip_id));
      if (sharedIds.length > 0) {
        const { data: sharedTrips, error: sharedError } = await supabase.from("trips").select("*").in("id", sharedIds);
        if (sharedError) throw sharedError;
        trips = sharedTrips;
      }
    }

      if (!trips || trips.length === 0) {
      if (tripId) {
        // RLS answers a request made with a stale session with no rows, not an error, so an
        // empty answer is not yet proof the trip is gone: refresh the session and ask once more.
        if (!options.sessionRefreshed && userId) {
          const { error: refreshError } = await supabase.auth.refreshSession();
          if (!refreshError) return fetchFreshTrip(tripId, { sessionRefreshed: true });
        }
        // A trip this device has seen opens from its cached copy rather than being swapped for another.
        if (userId && (await loadOfflineTripCache(userId))?.tripPlans?.[tripId]) return hydrateFromCache(tripId);
        // A trip asked for by id (a URL) that is gone or not shared opens the one the selection would pick.
        return fetchFreshTrip(undefined, { requestedTripId: tripId });
      }
      // Nothing loaded at all for a trip URL: say so instead of leaving the page empty.
      set({
        activeTrip: null,
        activeDayId: "",
        loading: false,
        hasFetched: true,
        ...(options.requestedTripId ? { error: TRIP_UNAVAILABLE_ERROR } : {}),
      });
      return;
    }

    const availableTrips = (trips ?? []) as TripDb[];
    const selectedTripId = tripId ?? resolveTripSelection({
      current_date: getCurrentDateString(),
      trips: availableTrips
        .filter((trip) => Boolean(trip.start_date && trip.end_date))
        .map((trip) => ({
          id: String(trip.id),
          name: String(trip.name),
          start_date: String(trip.start_date),
          end_date: String(trip.end_date),
          is_favorite: Boolean(trip.is_favorite),
          created_at: trip.created_at ?? "",
        })),
    }).selected_trip_id;

    const trip = availableTrips.find((item) => item.id === selectedTripId) ?? availableTrips[0];
    const { tripPlan, shoppingRemote } = await loadTripPlan(trip, userId);
    setShoppingTableMissing(!shoppingRemote);

    set((state) => {
      const nextTrips = sortTripSummariesForUi(
        state.trips.some((summary) => summary.id === tripPlan.id)
          ? state.trips.map((summary) => (summary.id === tripPlan.id ? buildTripSummaryFromPlan(tripPlan) : summary))
          : [buildTripSummaryFromPlan(tripPlan), ...state.trips]
      );
      const todayDay = findTripToday(tripPlan);

      const nextActiveDayId = tripPlan.days.some((day) => day.id === state.activeDayId)
        ? state.activeDayId
        : todayDay?.id ?? tripPlan.days[0]?.id ?? "";

      return {
        activeTrip: tripPlan,
        activeDayId: nextActiveDayId,
        trips: nextTrips,
        loading: false,
        hasFetched: true,
        error: null,
      };
    });

    await persistCacheFromState();
  };

  return {
    fetchAllTrips: async () => {
      const userId = getCurrentUserId();
      if (!userId) {
        set({ trips: [], hasFetched: true, loading: false, error: null });
        return;
      }

      if (!isOnline()) {
        const cache = await loadOfflineTripCache(userId);
        set({
          trips: cache?.trips ?? [],
          loading: false,
          hasFetched: true,
          error: null,
        });
        return;
      }

      try {
        const { data, error } = await supabase
          .from("trips")
          .select("*, trip_days(count), activities(count)");
        if (error) throw error;

        const trips = sortTripSummariesForUi(
          (data ?? []).map((trip) =>
            buildTripSummaryFromDb(trip as TripDb & { trip_days?: { count: number }[]; activities?: { count: number }[] })
          )
        );

        set({ trips, error: null, hasFetched: true, loading: false });
        await persistCacheFromState();
        void cacheAllTrips((data ?? []) as TripDb[]);
      } catch (error) {
        console.error("Plania: fetchAllTrips error", error);
        await hydrateFromCache();
      }
    },

    fetchActiveTrip: async (tripId, skipLoading = false) => {
      const resolvedTripId = tripId ?? get().activeTrip?.id;

      // Draft (unsaved template) trips are not in the database; skip fetching.
      if (get().activeTripIsDraft && resolvedTripId === get().activeTrip?.id) {
        return;
      }

      if (!skipLoading) set({ loading: true, error: null, hasFetched: false });
      else set({ error: null });

      if (!isOnline()) {
        await hydrateFromCache(resolvedTripId);
        return;
      }

      try {
        await fetchFreshTrip(resolvedTripId);
      } catch (error) {
        console.error("Plania: fetchActiveTrip error", error);
        await hydrateFromCache(resolvedTripId);
        if (resolvedTripId && !get().activeTrip) set({ error: TRIP_UNAVAILABLE_ERROR });
      }
    },

    switchTrip: async (tripId) => {
      await get().fetchActiveTrip(tripId, true);
    },

    clearData: () => {
      set({
        activeTrip: null,
        activeTripIsDraft: false,
        trips: [],
        activeDayId: "",
        hasFetched: false,
        loading: false,
        error: null,
      });
    },
  };
}
