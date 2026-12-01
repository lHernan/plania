import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import {
  MEMORIES_TABLE,
  MEMORY_AUDIENCE_TABLE,
  MEMORY_PHOTOS_TABLE,
  fetchTripMembers,
  isMissingMemoriesTable,
  removeMemoryObjects,
  saveMemoryAudienceChoice,
  uploadMemoryPhotos,
  type MemoryError,
} from "@/lib/memories-sync";
import { forgetMemoryPhotoUrl } from "@/lib/memory-photos";
import type { Memory, TripPlan } from "@/lib/types";
import { memoryFields, otherMembers } from "@/store/itinerary/mapping";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";

type MemoryActions = Pick<Store, "loadTripMembers" | "createMemory" | "updateMemory" | "deleteMemory" | "addMemoryPhotos" | "removeMemoryPhoto" | "setMemoryAudience">;

export function createMemoryActions({ get, writeState }: StoreKernel): MemoryActions {
  /** Draft, offline and signed-out checks shared by every memory action (no request is made). */
  const guardMemoryAction = (): { trip: TripPlan; userId: string } | { error: MemoryError } => {
    const trip = get().activeTrip;
    if (!trip) return { error: "forbidden" };
    // A draft has no row yet, so a memory has no trip to belong to.
    if (get().activeTripIsDraft) return { error: "draft" };
    if (!isOnline()) return { error: "offline" };
    const userId = getCurrentUserId();
    if (!userId) return { error: "forbidden" };
    return { trip, userId };
  };

  /** Only the author changes a memory; RLS enforces it anyway. */
  const guardOwnMemory = (memoryId: string): { trip: TripPlan; userId: string; memory: Memory } | { error: MemoryError } => {
    const guard = guardMemoryAction();
    if ("error" in guard) return guard;
    const memory = guard.trip.memories?.find((entry) => entry.id === memoryId);
    if (!memory || memory.authorId !== guard.userId) return { error: "forbidden" };
    return { ...guard, memory };
  };

  const memoryWriteError = (error: { code?: string; message?: string }): MemoryError => {
    if (isMissingMemoriesTable(error)) return "unavailable";
    return error.code === "42501" ? "forbidden" : "failed";
  };

  const writeMemories = (tripId: string, update: (memories: Memory[]) => Memory[]) =>
    writeState((state) => ({
      activeTrip: state.activeTrip?.id === tripId ? { ...state.activeTrip, memories: update(state.activeTrip.memories ?? []) } : state.activeTrip,
    }));

  const patchMemory = (tripId: string, memoryId: string, update: (memory: Memory) => Memory) =>
    writeMemories(tripId, (memories) => memories.map((memory) => (memory.id === memoryId ? update(memory) : memory)));

  return {
    loadTripMembers: async (tripId) => {
      if (get().activeTripIsDraft && get().activeTrip?.id === tripId) return { members: [], error: "draft" };
      if (!isOnline()) return { members: [], error: "offline" };
      return fetchTripMembers(supabase as never, tripId);
    },

    createMemory: async (input) => {
      const guard = guardMemoryAction();
      if ("error" in guard) return guard;
      const { trip, userId } = guard;
      const fields = memoryFields(trip, input);
      if (!fields || (input.audience !== "trip" && input.audience !== "selected")) return { error: "invalid" };

      const memoryId = crypto.randomUUID();
      const audienceUserIds = input.audience === "selected" ? otherMembers(input.audienceUserIds ?? [], userId) : [];
      try {
        // author_id is left to the database default (auth.uid()).
        const { error } = await supabase.from(MEMORIES_TABLE).insert({
          id: memoryId,
          trip_id: trip.id,
          activity_id: fields.activity_id ?? null,
          note: fields.note ?? null,
          rating: fields.rating ?? null,
          audience: input.audience,
        });
        if (error) return { error: memoryWriteError(error) };
        if (audienceUserIds.length > 0) {
          const { error: audienceError } = await supabase
            .from(MEMORY_AUDIENCE_TABLE)
            .insert(audienceUserIds.map((user_id) => ({ memory_id: memoryId, user_id })));
          if (audienceError) {
            // Without its audience the memory would be the author's only: undo it instead.
            await supabase.from(MEMORIES_TABLE).delete().eq("id", memoryId);
            return { error: memoryWriteError(audienceError) };
          }
        }
      } catch {
        return { error: "failed" };
      }

      const { photos, failed } = await uploadMemoryPhotos(supabase as never, { tripId: trip.id, memoryId, files: input.photos ?? [], firstSortOrder: 0 });
      const now = new Date().toISOString();
      const memory: Memory = {
        id: memoryId,
        tripId: trip.id,
        activityId: fields.activity_id ?? null,
        authorId: userId,
        note: fields.note ?? null,
        rating: fields.rating ?? null,
        audience: input.audience,
        audienceUserIds,
        photos,
        createdAt: now,
        updatedAt: now,
      };
      await writeMemories(trip.id, (memories) => [...memories, memory]);
      saveMemoryAudienceChoice(trip.id, input.audience);
      return { memoryId, failedPhotos: failed };
    },

    updateMemory: async (memoryId, patch) => {
      const guard = guardOwnMemory(memoryId);
      if ("error" in guard) return guard;
      const fields = memoryFields(guard.trip, patch);
      if (!fields) return { error: "invalid" };
      if (Object.keys(fields).length === 0) return {};
      try {
        const { error } = await supabase.from(MEMORIES_TABLE).update(fields).eq("id", memoryId);
        if (error) return { error: memoryWriteError(error) };
      } catch {
        return { error: "failed" };
      }
      await patchMemory(guard.trip.id, memoryId, (memory) => ({
        ...memory,
        ...("activity_id" in fields ? { activityId: fields.activity_id ?? null } : {}),
        ...("note" in fields ? { note: fields.note ?? null } : {}),
        ...("rating" in fields ? { rating: fields.rating ?? null } : {}),
        updatedAt: new Date().toISOString(),
      }));
      return {};
    },

    deleteMemory: async (memoryId) => {
      const guard = guardOwnMemory(memoryId);
      if ("error" in guard) return guard;
      // Objects first: the storage delete policy needs the memory row to recognise its author.
      const paths = guard.memory.photos.map((photo) => photo.path);
      await removeMemoryObjects(supabase as never, paths);
      paths.forEach(forgetMemoryPhotoUrl);
      try {
        const { error } = await supabase.from(MEMORIES_TABLE).delete().eq("id", memoryId);
        if (error) return { error: memoryWriteError(error) };
      } catch {
        return { error: "failed" };
      }
      await writeMemories(guard.trip.id, (memories) => memories.filter((memory) => memory.id !== memoryId));
      return {};
    },

    addMemoryPhotos: async (memoryId, files) => {
      const guard = guardOwnMemory(memoryId);
      if ("error" in guard) return guard;
      const firstSortOrder = guard.memory.photos.reduce((max, photo) => Math.max(max, photo.sortOrder + 1), 0);
      const { photos, failed } = await uploadMemoryPhotos(supabase as never, { tripId: guard.trip.id, memoryId, files, firstSortOrder });
      if (photos.length > 0) await patchMemory(guard.trip.id, memoryId, (memory) => ({ ...memory, photos: [...memory.photos, ...photos] }));
      return { failedPhotos: failed };
    },

    removeMemoryPhoto: async (memoryId, photoId) => {
      const guard = guardOwnMemory(memoryId);
      if ("error" in guard) return guard;
      const photo = guard.memory.photos.find((entry) => entry.id === photoId);
      if (!photo) return { error: "invalid" };
      try {
        const { error } = await supabase.from(MEMORY_PHOTOS_TABLE).delete().eq("id", photoId);
        if (error) return { error: memoryWriteError(error) };
      } catch {
        return { error: "failed" };
      }
      await removeMemoryObjects(supabase as never, [photo.path]);
      forgetMemoryPhotoUrl(photo.path);
      await patchMemory(guard.trip.id, memoryId, (memory) => ({ ...memory, photos: memory.photos.filter((entry) => entry.id !== photoId) }));
      return {};
    },

    setMemoryAudience: async (memoryId, audience, userIds) => {
      const guard = guardOwnMemory(memoryId);
      if ("error" in guard) return guard;
      if (audience !== "trip" && audience !== "selected") return { error: "invalid" };
      const current = guard.memory.audienceUserIds;
      const next = audience === "selected" ? otherMembers(userIds, guard.userId) : [];
      const added = next.filter((userId) => !current.includes(userId));
      const removed = current.filter((userId) => !next.includes(userId));
      // The order never shows it to someone not chosen: new people are added before the memory
      // is restricted, and old ones are dropped only after it is restricted or widened.
      // Rows already added by a failed earlier attempt are skipped, and the audience is always
      // sent: another device of the author may have changed it since this one loaded.
      try {
        if (added.length > 0) {
          const { error } = await supabase
            .from(MEMORY_AUDIENCE_TABLE)
            .upsert(added.map((user_id) => ({ memory_id: memoryId, user_id })), { onConflict: "memory_id,user_id", ignoreDuplicates: true });
          if (error) return { error: memoryWriteError(error) };
        }
        const { error: audienceError } = await supabase.from(MEMORIES_TABLE).update({ audience }).eq("id", memoryId);
        if (audienceError) return { error: memoryWriteError(audienceError) };
        if (removed.length > 0) {
          const { error } = await supabase.from(MEMORY_AUDIENCE_TABLE).delete().eq("memory_id", memoryId).in("user_id", removed);
          if (error) return { error: memoryWriteError(error) };
        }
      } catch {
        return { error: "failed" };
      }
      await patchMemory(guard.trip.id, memoryId, (memory) => ({ ...memory, audience, audienceUserIds: next, updatedAt: new Date().toISOString() }));
      saveMemoryAudienceChoice(guard.trip.id, audience);
      return {};
    },
  };
}
