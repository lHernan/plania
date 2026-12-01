import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { compressImage } from "@/lib/image-compress";
import { parseTravelContext } from "@/lib/travel-context";
import { consecutiveDates, withoutUndatedFlag } from "@/lib/trip-undated";
import {
  TRIP_COVERS_BUCKET,
  canEditTripCover,
  tripCoverObjectPath,
  validateTripCoverFile,
  type TripCoverError,
} from "@/lib/trip-cover";
import type { TripPlan } from "@/lib/types";
import { applyFavoritePlanState, applyFavoriteSummaryState } from "@/store/itinerary/mapping";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";

type TripSettingsActions = Pick<Store, "setTripFavorite" | "saveTravelContext" | "setTripDates" | "setTripCover" | "removeTripCover">;

export function createTripSettingsActions({ set, get, writeState, enqueueMutation, persistCacheFromState }: StoreKernel): TripSettingsActions {
  /** Who may change the active trip's cover; the server (set_trip_cover + storage policies) decides anyway. */
  const guardTripCover = (): { trip: TripPlan } | { error: TripCoverError } => {
    const trip = get().activeTrip;
    if (!trip) return { error: "forbidden" };
    // A draft has no row yet, so there is no trip folder to upload into.
    if (get().activeTripIsDraft) return { error: "draft" };
    if (!canEditTripCover(trip, getCurrentUserId())) return { error: "forbidden" };
    return { trip };
  };

  /** Best effort: an object left behind only costs storage, never breaks the trip. */
  const removeCoverObject = async (path: string) => {
    try {
      await supabase.storage.from(TRIP_COVERS_BUCKET).remove([path]);
    } catch (error) {
      console.error("Plania: trip cover cleanup error", error);
    }
  };

  /**
   * Sets trips.cover_path through set_trip_cover (editors cannot update the trips row
   * directly) and returns the path it replaced.
   */
  const pointTripAtCover = async (tripId: string, path: string | null): Promise<{ previous: string | null } | { error: TripCoverError }> => {
    try {
      const { data, error } = await supabase.rpc("set_trip_cover", { p_trip_id: tripId, p_cover_path: path });
      if (!error) return { previous: typeof data === "string" ? data : null };
      // Function or column missing: the migration has not been applied yet.
      const missing = ["PGRST202", "42883", "42703"].includes(String(error.code ?? "")) || /set_trip_cover|cover_path/.test(error.message ?? "");
      if (missing) return { error: "unavailable" };
      return { error: error.code === "42501" ? "forbidden" : "upload" };
    } catch {
      return { error: "upload" };
    }
  };

  const applyCoverPath = async (tripId: string, coverPath: string | null) => {
    await writeState((state) => ({
      activeTrip: state.activeTrip?.id === tripId ? { ...state.activeTrip, coverPath } : state.activeTrip,
      trips: state.trips.map((trip) => (trip.id === tripId ? { ...trip, coverPath } : trip)),
    }));
  };

  return {
    setTripFavorite: async (tripId) => {
      const userId = getCurrentUserId();
      if (!userId) return;

      const selectedTrip = get().trips.find((trip) => trip.id === tripId);
      if (!selectedTrip) return;

      const nextFavorite = !selectedTrip.isFavorite;
      const previousTrips = get().trips;
      const previousActiveTrip = get().activeTrip;

      await writeState((state) => ({
        trips: applyFavoriteSummaryState(state.trips, tripId, nextFavorite),
        activeTrip: applyFavoritePlanState(state.activeTrip, tripId, nextFavorite),
        error: null,
      }));

      if (!isOnline()) {
        await enqueueMutation("update", "trip_favorite", { tripId, isFavorite: nextFavorite });
        return;
      }

      try {
        if (nextFavorite) {
          const { error: clearError } = await supabase
            .from("trips")
            .update({ is_favorite: false })
            .eq("user_id", userId)
            .eq("is_favorite", true);
          if (clearError) throw clearError;
        }

        const { error } = await supabase
          .from("trips")
          .update({ is_favorite: nextFavorite })
          .eq("id", tripId)
          .eq("user_id", userId);
        if (error) throw error;
      } catch (error) {
        set({
          trips: previousTrips,
          activeTrip: previousActiveTrip,
          error: error instanceof Error ? error.message : "Failed to update favorite trip",
        });
        await persistCacheFromState();
      }
    },

    saveTravelContext: async (travelContext) => {
      const activeTrip = get().activeTrip;
      const userId = getCurrentUserId();
      if (!activeTrip || !userId || activeTrip.userId !== userId) {
        return { error: "Only the trip owner can edit its travel context." };
      }
      if (!isOnline()) return { error: "Connect to the internet to save travel context." };

      const normalizedContext = travelContext ? parseTravelContext(travelContext) : null;
      if (travelContext && !normalizedContext) return { error: "Travel context contains invalid values." };

      let updateQuery = supabase
        .from("trips")
        .update({ travel_context: normalizedContext })
        .eq("id", activeTrip.id)
        .eq("user_id", userId);
      updateQuery = activeTrip.travelContext
        ? updateQuery.eq("travel_context", activeTrip.travelContext)
        : updateQuery.is("travel_context", null);

      const { data, error } = await updateQuery.select("id").maybeSingle();
      if (error) return { error: error.message };
      if (!data) return { error: "conflict" };

      await writeState((state) => ({
        activeTrip: state.activeTrip?.id === activeTrip.id
          ? { ...state.activeTrip, travelContext: normalizedContext ?? undefined }
          : state.activeTrip,
      }));
      return {};
    },

    setTripDates: async (startDate) => {
      const activeTrip = get().activeTrip;
      const userId = getCurrentUserId();
      if (!activeTrip) return { error: "No trip to date." };
      const dates = consecutiveDates(startDate, activeTrip.days.length);
      const startOfTrip = dates[0] ?? startDate;
      const endOfTrip = dates.at(-1) ?? startDate;
      const travelContext = withoutUndatedFlag(activeTrip.travelContext);
      const dated = (plan: TripPlan): TripPlan => ({
        ...plan,
        startDate: startOfTrip,
        endDate: endOfTrip,
        travelContext: travelContext ?? undefined,
        days: plan.days.map((day, index) => ({ ...day, date: dates[index] ?? day.date })),
      });

      // A draft lives only on this device until it is saved.
      if (get().activeTripIsDraft) {
        set((state) => ({ activeTrip: state.activeTrip?.id === activeTrip.id ? dated(state.activeTrip) : state.activeTrip }));
        return {};
      }
      if (!userId || activeTrip.userId !== userId) return { error: "Only the trip owner can set its dates." };
      // Every day changes at once, so it is not queued for later like a single edit.
      if (!isOnline()) return { error: "offline" };

      // Days first, in order: the trip only stops being undated once they all have their date.
      const dayResults = await Promise.all(
        activeTrip.days.map((day, index) => supabase.from("trip_days").update({ date: dates[index] }).eq("id", day.id)),
      );
      const dayError = dayResults.find((result) => result.error)?.error;
      if (dayError) return { error: dayError.message };

      const { error } = await supabase
        .from("trips")
        .update({ start_date: startOfTrip, end_date: endOfTrip, travel_context: travelContext })
        .eq("id", activeTrip.id)
        .eq("user_id", userId);
      if (error) return { error: error.message };

      await writeState((state) => ({
        activeTrip: state.activeTrip?.id === activeTrip.id ? dated(state.activeTrip) : state.activeTrip,
      }));
      return {};
    },

    setTripCover: async (file) => {
      const guard = guardTripCover();
      if ("error" in guard) return guard;
      const invalid = validateTripCoverFile(file);
      if (invalid) return { error: invalid };
      if (!isOnline()) return { error: "offline" };

      const tripId = guard.trip.id;
      // Downscaled WebP when the browser can; otherwise the validated original.
      const upload = await compressImage(file);
      const path = tripCoverObjectPath(tripId, upload.type);
      try {
        const { error: uploadError } = await supabase.storage
          .from(TRIP_COVERS_BUCKET)
          .upload(path, upload, { contentType: upload.type, upsert: false, cacheControl: "3600" });
        if (uploadError) return { error: /bucket not found/i.test(uploadError.message ?? "") ? "unavailable" : "upload" };
      } catch {
        return { error: "upload" };
      }

      const result = await pointTripAtCover(tripId, path);
      if ("error" in result) {
        await removeCoverObject(path);
        return result;
      }
      if (result.previous && result.previous !== path) await removeCoverObject(result.previous);
      await applyCoverPath(tripId, path);
      return {};
    },

    removeTripCover: async () => {
      const guard = guardTripCover();
      if ("error" in guard) return guard;
      if (!isOnline()) return { error: "offline" };

      const tripId = guard.trip.id;
      const result = await pointTripAtCover(tripId, null);
      if ("error" in result) return result;
      if (result.previous) await removeCoverObject(result.previous);
      await applyCoverPath(tripId, null);
      return {};
    },
  };
}
