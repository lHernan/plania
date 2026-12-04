"use client";

import { create } from "zustand";
import { supabase } from "@/lib/supabase";
import type { DayPlanOps } from "@/lib/day-genius/apply";
import {
  SHOPPING_TABLE,
  isMissingShoppingTable,
  isUuid,
  shoppingItemToDb,
} from "@/lib/shopping/db";
import {
  type MemoryError,
  type MemoryPatch,
  type NewMemory,
} from "@/lib/memories-sync";
import {
  createOfflineId,
  enqueueOfflineMutation,
  loadOfflineTripCache,
  saveOfflineTripCache,
  clearOfflineTripCache,
  type OfflineMutationQueueEntry,
} from "@/lib/offline-state";
import type {
  Activity,
  ActivityState,
  CriticalReservation,
  FocusArea,
  MemoryAudience,
  PackingList,
  PackingScope,
  SharedTripSummary,
  ShoppingItem,
  TripDay,
  TripPlan,
  TripMember,
  TripShareUser,
  TripSummary,
  TravelContext,
} from "@/lib/types";
import { resolvePreferredCurrency, withTripCurrency } from "@/lib/trip-currency";
import { isTripUndated } from "@/lib/trip-undated";
import type { TripCoverError } from "@/lib/trip-cover";
import { useAuthStore } from "@/store/use-auth-store";
import { useOfflineStore } from "@/store/use-offline-store";
import {
  buildTripSummaryFromPlan,
  normalizeTripPlan,
  sortTripSummariesForUi,
  buildSeedDays,
} from "@/store/itinerary/mapping";

import type { StoreKernel } from "@/store/itinerary/kernel";
import { createActivityActions } from "@/store/itinerary/activities-slice";
import { createDayActions } from "@/store/itinerary/days-slice";
import { createFileActions } from "@/store/itinerary/files-slice";
import { createMemoryActions } from "@/store/itinerary/memories-slice";
import { createPackingActions } from "@/store/itinerary/packing-slice";
import { createReservationActions } from "@/store/itinerary/reservations-slice";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";
import { createSharingActions } from "@/store/itinerary/sharing-slice";
import { createShoppingActions } from "@/store/itinerary/shopping-slice";
import { createSyncActions } from "@/store/itinerary/sync-slice";
import { createTripLoadingActions } from "@/store/itinerary/trip-loading-slice";

export { TRIP_UNAVAILABLE_ERROR } from "@/store/itinerary/trip-loading-slice";

import { createTripSettingsActions } from "@/store/itinerary/trip-settings-slice";

export { mapActivityFromDb } from "@/store/itinerary/mapping";


export type NewActivity = Omit<Activity, "id" | "tripId" | "userId">;

export type Store = {
  activeTrip: TripPlan | null;
  activeTripIsDraft: boolean;
  trips: TripSummary[];
  sharedTrips: SharedTripSummary[];
  tripShares: TripShareUser[];
  sharesLoading: boolean;
  activeDayId: string;
  dayScrollY: Record<string, number>;
  loading: boolean;
  isImporting: boolean;
  hasFetched: boolean;
  error: string | null;
  fetchAllTrips: () => Promise<void>;
  fetchSharedTrips: () => Promise<void>;
    shareTrip: (tripId: string, email: string, role?: "viewer" | "editor") => Promise<{ error?: string }>;
  fetchTripShares: (tripId: string) => Promise<void>;
    revokeTripShare: (tripId: string, userId: string) => Promise<void>;
    updateTripShareRole: (tripId: string, userId: string, role: "viewer" | "editor") => Promise<void>;
  fetchActiveTrip: (tripId?: string, skipLoading?: boolean) => Promise<void>;
    createTrip: (name: string, startDate?: string, endDate?: string) => Promise<void>;
    cloneTrip: (template: TripPlan, name?: string, startDate?: string) => Promise<void>;
    loadTemplate: (template: TripPlan) => void;
    saveDraft: () => Promise<{ error?: string }>;
  deleteTrip: (tripId: string) => Promise<void>;
  setTripFavorite: (tripId: string) => Promise<void>;
  saveTravelContext: (travelContext: TravelContext | null) => Promise<{ error?: string }>;
  /** [Fijar fechas] of an undated trip: consecutive day dates from `startDate`; "offline" without a connection. */
  setTripDates: (startDate: string) => Promise<{ error?: string }>;
  /**
   * Uploads a new cover (owner or editor, saved trip, online) to trip-covers/<tripId>/, points
   * the trip at it and removes the previous object. Invalid files are rejected before any request.
   */
  setTripCover: (file: File) => Promise<{ error?: TripCoverError }>;
  /** Back to the default placeholder: clears the trip's cover and removes its object. */
  removeTripCover: () => Promise<{ error?: TripCoverError }>;
  // Memories (trip_memories_migration.sql) are online-only: every action answers "offline"
  // without a connection and "draft" for a trip that is not saved yet, before any request.
  // Only the author edits, deletes or changes the audience of a memory ("forbidden" otherwise).
  /** The owner and everyone the trip is shared with, for any member (trip_members). */
  loadTripMembers: (tripId: string) => Promise<{ members: TripMember[]; error?: MemoryError }>;
  /**
   * Saves a memory of the active trip, then its audience and photos (compressed, uploaded to
   * trip-memories/<trip>/<memory>/). A photo that fails keeps the memory: failedPhotos holds
   * the indexes of input.photos that were not saved.
   */
  createMemory: (input: NewMemory) => Promise<{ error?: MemoryError; memoryId?: string; failedPhotos?: number[] }>;
  updateMemory: (memoryId: string, patch: MemoryPatch) => Promise<{ error?: MemoryError }>;
  /** Removes the photo objects (best effort) and then the memory; photos and audience rows cascade. */
  deleteMemory: (memoryId: string) => Promise<{ error?: MemoryError }>;
  addMemoryPhotos: (memoryId: string, files: File[]) => Promise<{ error?: MemoryError; failedPhotos?: number[] }>;
  removeMemoryPhoto: (memoryId: string, photoId: string) => Promise<{ error?: MemoryError }>;
  /** "trip" shares it with every member; "selected" only with userIds (the author always sees it). */
  setMemoryAudience: (memoryId: string, audience: MemoryAudience, userIds: string[]) => Promise<{ error?: MemoryError }>;
  switchTrip: (tripId: string) => Promise<void>;
  clearData: () => void;
  addTripDay: (date: string, city: string, label: string) => Promise<void>;
  removeTripDay: (dayId: string) => Promise<void>;
  updateTripDay: (dayId: string, updates: Partial<TripDay>) => Promise<void>;
  setActiveDay: (dayId: string) => void;
  setDayScroll: (dayId: string, y: number) => void;
  addActivity: (activity: Omit<Activity, "id" | "tripId" | "userId">) => Promise<void>;
  /** Optimistic update; rolls back and resolves false when the remote write fails. */
  updateActivityState: (dayId: string, activityId: string, state: ActivityState) => Promise<boolean>;
  patchActivity: (dayId: string, activityId: string, patch: Partial<Activity>) => Promise<void>;
  /**
   * Who an activity is for (empty = shared with everyone). Optimistic; rolls back and resolves
   * false when the remote write fails. Queued offline and while the activity is not synced yet.
   */
  setActivityParticipants: (dayId: string, activityId: string, userIds: string[]) => Promise<boolean>;
  /** Reloads who each activity of the open trip is for (another member changed it); keeps the rest. */
  refreshActivityParticipants: (tripId: string) => Promise<void>;
  removeActivity: (dayId: string, activityId: string) => Promise<void>;
  reorderActivities: (dayId: string, sourceId: string, targetId: string) => Promise<void>;
  reorderActivitiesToOrder: (dayId: string, orderedActivityIds: string[]) => Promise<void>;
  toggleBooking: (bookingId: string) => Promise<void>;
  duplicateActivity: (dayId: string, activityId: string) => Promise<void>;
  addImportedActivities: (dayId: string, activities: Omit<Activity, "id" | "dayId" | "sort_order" | "tripId" | "userId">[]) => Promise<void>;
  /**
   * Inserts several activities (possibly on different days) in one request with client-generated
   * ids, refetching once. Online only. All-or-nothing: on failure nothing stays in the itinerary.
   */
  addActivitiesBatch: (activities: NewActivity[]) => Promise<{ ok: true; ids: string[] } | { ok: false; error: string }>;
  addReservation: (reservation: Omit<CriticalReservation, "id" | "userId">) => Promise<void>;
  patchReservation: (reservationId: string, patch: Partial<CriticalReservation>) => Promise<void>;
  removeReservation: (reservationId: string) => Promise<void>;
  addShoppingItems: (items: ShoppingItem[]) => Promise<void>;
  toggleShoppingItemStatus: (itemId: string) => Promise<void>;
  updateShoppingItem: (itemId: string, patch: Partial<ShoppingItem>) => Promise<void>;
  removeShoppingItem: (itemId: string) => Promise<void>;
  ignoreShoppingSuggestion: (ignoreKey: string) => Promise<void>;
  /** Generation: replaces the chosen packing list (mine, or the shared one) with a new one. */
  replacePackingList: (scope: PackingScope, list: PackingList) => Promise<void>;
  /** Adds a manual item to the first category of the chosen list. */
  addPackingItem: (scope: PackingScope, name: string) => Promise<void>;
  togglePackingItem: (itemId: string) => Promise<void>;
  /** Shared list only: who brings the item (a trip member), or nobody. */
  assignPackingItem: (itemId: string, userId: string | null) => Promise<void>;
  removePackingItem: (itemId: string) => Promise<void>;
  uploadActivityFile: (activityId: string, file: File) => Promise<void>;
  deleteActivityFile: (fileId: string) => Promise<void>;
  setFileFocusArea: (fileId: string, focusArea: FocusArea | null) => Promise<void>;
  setIsImporting: (status: boolean) => void;
  /**
   * Applies the changes accepted from the day genius: field updates (time, duration, day,
   * order) and new suggested activities. Never deletes. Online only; when an update fails,
   * the updates already applied are restored.
   */
  applyDayPlan: (ops: DayPlanOps) => Promise<{ ok: true } | { ok: false; error: string }>;
  syncPendingMutations: () => Promise<void>;
};

/** The travel context a new trip is saved with: the given one, carrying a currency. */
function newTripContext(context?: TravelContext) {
  return withTripCurrency(context, resolvePreferredCurrency(useAuthStore.getState().user));
}

export const useItineraryStore = create<Store>((set, get) => {
  // Each cache write reads, changes and saves the whole cache: one at a time, so none undoes another.
  let cacheWrites: Promise<unknown> = Promise.resolve();
  const queueCacheWrite = <T,>(write: () => Promise<T>): Promise<T> => {
    const run = cacheWrites.then(write, write);
    cacheWrites = run.catch(() => {});
    return run;
  };

  const persistCacheFromState = () => queueCacheWrite(async () => {
    const userId = getCurrentUserId() ?? get().activeTrip?.userId ?? null;
    if (!userId) return;

    const existingCache = await loadOfflineTripCache(userId);
    const tripPlans = { ...(existingCache?.tripPlans ?? {}) };
    const activeTrip = get().activeTrip;
    if (activeTrip) {
      tripPlans[activeTrip.id] = normalizeTripPlan(activeTrip);
    }

    await saveOfflineTripCache(userId, {
      trips: get().trips,
      tripPlans,
      latestTripId: activeTrip?.id ?? existingCache?.latestTripId ?? null,
      cachedAt: Date.now(),
    });
  });

  const writeState = async (updater: Partial<Store> | ((state: Store) => Partial<Store>)) => {
    set(updater as never);
    const activeTrip = get().activeTrip;
    if (activeTrip) {
      set((state) => ({
        trips: sortTripSummariesForUi(
          state.trips.some((trip) => trip.id === activeTrip.id)
            ? state.trips.map((trip) => (trip.id === activeTrip.id ? buildTripSummaryFromPlan(activeTrip) : trip))
            : [buildTripSummaryFromPlan(activeTrip), ...state.trips]
        ),
      }));
    }
    await persistCacheFromState();
  };

  const removeTripFromCache = (tripId: string) => queueCacheWrite(async () => {
    const userId = getCurrentUserId() ?? get().activeTrip?.userId ?? null;
    if (!userId) return;

    const cache = await loadOfflineTripCache(userId);
    if (!cache) return;
    const nextTripPlans = { ...cache.tripPlans };
    delete nextTripPlans[tripId];

    await saveOfflineTripCache(userId, {
      trips: cache.trips.filter((trip) => trip.id !== tripId),
      tripPlans: nextTripPlans,
      latestTripId: cache.latestTripId === tripId ? null : cache.latestTripId,
      cachedAt: Date.now(),
    });
  });

  const enqueueMutation = async (
    operation: OfflineMutationQueueEntry["operation"],
    target: OfflineMutationQueueEntry["target"],
    payload: OfflineMutationQueueEntry["payload"]
  ) => {
    const userId = getCurrentUserId() ?? get().activeTrip?.userId;
    if (!userId) return;

    await enqueueOfflineMutation({
      id: createOfflineId("mutation"),
      operation,
      target,
      payload,
      timestamp: Date.now(),
      userId,
      attempts: 0,
      nextRetryAt: 0,
    });

    await useOfflineStore.getState().refreshPendingCount();
  };

  const kernel: StoreKernel = { set, get, writeState, enqueueMutation, persistCacheFromState, queueCacheWrite };

  return {
    activeTrip: null,
    activeTripIsDraft: false,
    trips: [],
    sharedTrips: [],
    tripShares: [],
    sharesLoading: false,
    activeDayId: "",
    dayScrollY: {},
    loading: false,
    isImporting: false,
    hasFetched: false,
    error: null,

    ...createSharingActions(kernel),

    ...createTripLoadingActions(kernel),

    createTrip: async (name, startDate, endDate) => {
      const userId = getCurrentUserId();
      if (!userId) return;

      // Without a start date the trip is planned by number of days (one to begin with): its
      // day gets a placeholder date and the trip itself has no start or end.
      const undated = !startDate;
      const seedStartDate = startDate || new Date().toISOString().split("T")[0];
      const seedEndDate = (!undated && endDate) || seedStartDate;
      const finalStartDate = undated ? null : seedStartDate;
      const finalEndDate = undated ? null : seedEndDate;
      const travelContext: TravelContext = undated ? { ...newTripContext(), undated: true } : newTripContext();

      if (!isOnline()) {
        const tripId = createOfflineId("trip");
        const days = buildSeedDays(tripId, userId, seedStartDate, seedEndDate);
        const tripPlan: TripPlan = {
          id: tripId,
          name,
          userId,
          ...(undated ? {} : { startDate: seedStartDate, endDate: seedEndDate }),
          createdAt: new Date().toISOString(),
          isFavorite: false,
          travelContext,
          days,
          criticalReservations: [],
          shoppingItems: [],
          ignoredShoppingSuggestionKeys: [],
        };

        await writeState((state) => ({
          activeTrip: tripPlan,
          activeDayId: days[0]?.id ?? "",
          trips: [buildTripSummaryFromPlan(tripPlan), ...state.trips.filter((trip) => trip.id !== tripId)],
          hasFetched: true,
          loading: false,
          error: null,
        }));

        await enqueueMutation("create", "trip", {
          tripId,
          name,
          startDate: finalStartDate,
          endDate: finalEndDate,
          travelContext,
        });
        return;
      }

      set({ loading: true });
      const { data: newTrip, error } = await supabase
        .from("trips")
        .insert({
          name,
          user_id: userId,
          start_date: finalStartDate,
          end_date: finalEndDate,
          travel_context: travelContext,
        })
        .select()
        .single();

      if (error) {
        set({ loading: false, error: error.message });
        return;
      }

      const daysToCreate = buildSeedDays(String(newTrip.id), userId, seedStartDate, seedEndDate).map((day) => ({
        trip_id: String(newTrip.id),
        user_id: userId,
        date: day.date,
        city: day.city,
        label: day.label,
      }));

      if (daysToCreate.length > 0) {
        await supabase.from("trip_days").insert(daysToCreate);
      }

      await get().fetchActiveTrip(String(newTrip.id), true);
    },

    cloneTrip: async (template, name, startDate) => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token || !session.user?.id) {
        set({ error: "Tu sesión no está activa. Inicia sesión de nuevo (y confirma tu email si es necesario)." });
        return;
      }
      const userId = session.user.id;

      const finalName = name?.trim() || template.name;
      const finalStartDate = startDate || template.startDate || new Date().toISOString().split("T")[0];
      // Compute end date based on template duration
      const start = new Date(finalStartDate);
      const end = new Date(start);
      end.setDate(end.getDate() + Math.max(0, template.days.length - 1));
      const finalEndDate = end.toISOString().split("T")[0];

      if (!isOnline()) {
        // Offline: create a local trip and queue mutations (simplified: treat as createTrip)
        await get().createTrip(finalName, finalStartDate, finalEndDate);
        return;
      }

      set({ loading: true });
      const { data: newTrip, error } = await supabase
        .from("trips")
        .insert({
          name: finalName,
          user_id: userId,
          start_date: finalStartDate,
          end_date: finalEndDate,
          travel_context: newTripContext(template.travelContext?.currency ? { version: 1, currency: template.travelContext.currency } : undefined),
        })
        .select()
        .single();

      if (error || !newTrip) {
        set({ loading: false, error: error?.message ?? "Failed to clone trip" });
        return;
      }

      const newTripId = String(newTrip.id);

      // Create days (let DB generate ids), then map old day id -> new day id
      const dayIdMap = new Map<string, string>();
      if (template.days.length > 0) {
        const daysToCreate = template.days.map((day) => ({
          trip_id: newTripId,
          user_id: userId,
          date: day.date,
          city: day.city,
          label: day.label,
        }));
        const { data: createdDays, error: daysError } = await supabase
          .from("trip_days")
          .insert(daysToCreate)
          .select("id, date, city, label");
        if (daysError) {
          set({ loading: false, error: daysError.message });
          return;
        }
        // Map by index (template.days order matches insert order)
        template.days.forEach((day, i) => {
          if (createdDays && createdDays[i]) {
            dayIdMap.set(day.id, String(createdDays[i].id));
          }
        });
      }

      // Create activities (let DB generate ids)
      const activitiesToCreate: Array<Record<string, unknown>> = [];
      for (const day of template.days) {
        const newDayId = dayIdMap.get(day.id);
        if (!newDayId) continue;
        for (const act of day.activities) {
          activitiesToCreate.push({
            trip_id: newTripId,
            user_id: userId,
            day_id: newDayId,
            title: act.title,
            time: act.time,
            duration_min: act.durationMin,
            notes: act.notes ?? null,
            location: act.location ?? null,
            maps_url: act.mapsUrl ?? null,
            reservation_url: act.reservationUrl ?? null,
            expected_cost: act.expectedCost ?? null,
            category: act.category,
            priority: act.priority,
            state: "pending",
            sort_order: act.sort_order,
          });
        }
      }

      if (activitiesToCreate.length > 0) {
        const { error: actsError } = await supabase.from("activities").insert(activitiesToCreate);
        if (actsError) {
          set({ loading: false, error: actsError.message });
          return;
        }
      }

      await get().fetchActiveTrip(newTripId, true);
    },

    loadTemplate: (template) => {
      const userId = getCurrentUserId();
      const plan: TripPlan = {
        ...template,
        id: template.id,
        userId: userId ?? null,
      };
      const firstDayId = plan.days[0]?.id ?? "";
      set({
        activeTrip: plan,
        activeTripIsDraft: true,
        activeDayId: firstDayId,
        loading: false,
        error: null,
        hasFetched: true,
      });
    },

    saveDraft: async () => {
      const activeTrip = get().activeTrip;
      if (!activeTrip || !get().activeTripIsDraft) {
        return { error: "No hay borrador para guardar." };
      }

      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token || !session.user?.id) {
        return { error: "Tu sesión no está activa. Inicia sesión de nuevo (y confirma tu email si es necesario)." };
      }
      const userId = session.user.id;

      set({ loading: true });
      // An undated trip (planned by number of days) is saved without a start or end.
      const undated = isTripUndated(activeTrip);
      const finalStartDate = undated ? null : activeTrip.startDate || new Date().toISOString().split("T")[0];
      const finalEndDate = undated ? null : activeTrip.endDate || finalStartDate;

      const { data: newTrip, error } = await supabase
        .from("trips")
        .insert({
          name: activeTrip.name,
          user_id: userId,
          start_date: finalStartDate,
          end_date: finalEndDate,
          // The style chosen while planning (travelers, preferences) stays with the saved trip,
          // which also takes the preferred currency unless the draft already has one.
          travel_context: newTripContext(activeTrip.travelContext),
        })
        .select()
        .single();

      if (error || !newTrip) {
        set({ loading: false, error: error?.message ?? "No se pudo guardar." });
        return { error: error?.message ?? "No se pudo guardar." };
      }

      const newTripId = String(newTrip.id);

      // Create days
      const dayIdMap = new Map<string, string>();
      if (activeTrip.days.length > 0) {
        const daysToCreate = activeTrip.days.map((day) => ({
          trip_id: newTripId,
          user_id: userId,
          date: day.date,
          city: day.city,
          label: day.label,
        }));
        const { data: createdDays, error: daysError } = await supabase
          .from("trip_days")
          .insert(daysToCreate)
          .select("id");
        if (daysError) {
          set({ loading: false, error: daysError.message });
          return { error: daysError.message };
        }
        activeTrip.days.forEach((day, i) => {
          if (createdDays && createdDays[i]) {
            dayIdMap.set(day.id, String(createdDays[i].id));
          }
        });
      }

      // Create activities
      const activitiesToCreate: Array<Record<string, unknown>> = [];
      for (const day of activeTrip.days) {
        const newDayId = dayIdMap.get(day.id);
        if (!newDayId) continue;
        for (const act of day.activities) {
          activitiesToCreate.push({
            trip_id: newTripId,
            user_id: userId,
            day_id: newDayId,
            title: act.title,
            time: act.time,
            duration_min: act.durationMin,
            notes: act.notes ?? null,
            location: act.location ?? null,
            maps_url: act.mapsUrl ?? null,
            reservation_url: act.reservationUrl ?? null,
            expected_cost: act.expectedCost ?? null,
            category: act.category,
            priority: act.priority,
            state: act.state ?? "pending",
            sort_order: act.sort_order,
          });
        }
      }

      if (activitiesToCreate.length > 0) {
        const { error: actsError } = await supabase.from("activities").insert(activitiesToCreate);
        if (actsError) {
          set({ loading: false, error: actsError.message });
          return { error: actsError.message };
        }
      }

      // Reservations added on the sample trip come along too (best effort).
      if (activeTrip.criticalReservations.length > 0) {
        const { error: reservationsError } = await supabase.from("critical_reservations").insert(
          activeTrip.criticalReservations.map((reservation) => ({
            trip_id: newTripId,
            user_id: userId,
            title: reservation.title,
            booking_deadline: reservation.bookingDeadline,
            reservation_date: reservation.reservationDate,
            booking_link: reservation.bookingLink,
            urgency: reservation.urgency,
            status: reservation.status,
            price: reservation.price,
          })),
        );
        if (reservationsError) console.error("Reservations copy failed:", reservationsError);
      }

      // The shopping list started on the sample trip comes along (best effort: without the
      // shopping_items table it simply stays empty on the saved trip).
      if (activeTrip.shoppingItems.length > 0) {
        const { error: shoppingError } = await supabase.from(SHOPPING_TABLE).insert(
          activeTrip.shoppingItems.map((item) => shoppingItemToDb({ ...item, id: isUuid(item.id) ? item.id : crypto.randomUUID() }, newTripId)),
        );
        if (shoppingError && !isMissingShoppingTable(shoppingError)) console.error("Shopping list copy failed:", shoppingError);
      }

      set({ activeTripIsDraft: false });
      await get().fetchActiveTrip(newTripId, true);
      return {};
    },

    deleteTrip: async (tripId) => {
      const previousTrips = get().trips;
      const nextTrips = previousTrips.filter((trip) => trip.id !== tripId);
      const nextActiveTrip = get().activeTrip?.id === tripId ? null : get().activeTrip;

      await writeState({
        trips: nextTrips,
        activeTrip: nextActiveTrip,
        activeDayId: nextActiveTrip?.days[0]?.id ?? "",
        loading: false,
        error: null,
      });
      await removeTripFromCache(tripId);

      if (!isOnline()) {
        await enqueueMutation("delete", "trip", { tripId });
        return;
      }

      try {
        await supabase.from("activities").delete().eq("trip_id", tripId);
        await supabase.from("critical_reservations").delete().eq("trip_id", tripId);
        await supabase.from("trip_days").delete().eq("trip_id", tripId);
        const { error } = await supabase.from("trips").delete().eq("id", tripId);
        if (error) throw error;
      } catch (error) {
        console.error("Plania: deleteTrip error", error);
        set({ error: error instanceof Error ? error.message : "Failed to delete trip" });
      }
    },

    ...createTripSettingsActions(kernel),

    ...createMemoryActions(kernel),

    ...createDayActions(kernel),
    ...createActivityActions(kernel),

    ...createReservationActions(kernel),
    ...createShoppingActions(kernel),
    ...createPackingActions(kernel),

    ...createFileActions(kernel),

    setIsImporting: (status) => set({ isImporting: status }),

    ...createSyncActions(kernel),
  };
});
