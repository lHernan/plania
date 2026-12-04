"use client";

import { create } from "zustand";
import type { DayPlanOps } from "@/lib/day-genius/apply";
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
import type { TripCoverError } from "@/lib/trip-cover";
import { useOfflineStore } from "@/store/use-offline-store";
import {
  buildTripSummaryFromPlan,
  normalizeTripPlan,
  sortTripSummariesForUi,
} from "@/store/itinerary/mapping";

import type { StoreKernel } from "@/store/itinerary/kernel";
import { createActivityActions } from "@/store/itinerary/activities-slice";
import { createDayActions } from "@/store/itinerary/days-slice";
import { createFileActions } from "@/store/itinerary/files-slice";
import { createMemoryActions } from "@/store/itinerary/memories-slice";
import { createPackingActions } from "@/store/itinerary/packing-slice";
import { createReservationActions } from "@/store/itinerary/reservations-slice";
import { getCurrentUserId } from "@/store/itinerary/runtime";
import { createSharingActions } from "@/store/itinerary/sharing-slice";
import { createShoppingActions } from "@/store/itinerary/shopping-slice";
import { createSyncActions } from "@/store/itinerary/sync-slice";
import { createTripCrudActions } from "@/store/itinerary/trip-crud-slice";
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

    ...createTripCrudActions(kernel),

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
