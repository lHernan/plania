import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { isMissingShoppingTable } from "@/lib/shopping/db";
import { isMissingPackingTable, writePackingChange } from "@/lib/packing-sync";
import { removeCachedDocument } from "@/lib/offline-documents";
import { deleteOfflineMutation, enqueueOfflineMutation, getRetryDelayMs, listOfflineMutations, type OfflineMutationQueueEntry } from "@/lib/offline-state";
import type { Activity, CriticalReservation, TripDay, TravelContext } from "@/lib/types";
import { useOfflineStore } from "@/store/use-offline-store";
import { type ActivityFileDb, type ActivityDb, type TripDayDb, type ReservationDb, mapActivityToDb } from "@/store/itinerary/mapping";
import { isOnline } from "@/store/itinerary/runtime";
import { writeShoppingChange } from "@/store/itinerary/shopping-sync";

const resolveMappedId = (value: unknown, idMap: Map<string, string>) => {
  if (typeof value !== "string") return value;
  return idMap.get(value) ?? value;
};

const processQueueEntry = async (entry: OfflineMutationQueueEntry, idMap: Map<string, string>) => {
  const payload = entry.payload;

  if (entry.target === "trip" && entry.operation === "create") {
    const name = String(payload.name ?? "");
    // A trip planned by number of days is created without a start or end.
    const undated = (payload.travelContext as TravelContext | undefined)?.undated === true;
    const startDate = undated ? null : String(payload.startDate ?? new Date().toISOString().split("T")[0]);
    const endDate = undated ? null : String(payload.endDate ?? startDate);
    const userId = entry.userId;
    const { data: newTrip, error } = await supabase
      .from("trips")
      .insert({
        name,
        user_id: userId,
        start_date: startDate,
        end_date: endDate,
        ...(payload.travelContext ? { travel_context: payload.travelContext } : {}),
      })
      .select()
      .single();

    if (error) throw error;
    idMap.set(String(payload.tripId), String(newTrip.id));
    return;
  }

  if (entry.target === "trip" && entry.operation === "delete") {
    const tripId = String(resolveMappedId(payload.tripId, idMap));
    await supabase.from("activities").delete().eq("trip_id", tripId);
    await supabase.from("critical_reservations").delete().eq("trip_id", tripId);
    await supabase.from("trip_days").delete().eq("trip_id", tripId);
    const { error } = await supabase.from("trips").delete().eq("id", tripId);
    if (error) throw error;
    return;
  }

  if (entry.target === "trip_favorite" && entry.operation === "update") {
    const tripId = String(resolveMappedId(payload.tripId, idMap));
    const nextFavorite = Boolean(payload.isFavorite);

    if (nextFavorite) {
      const { error: clearError } = await supabase
        .from("trips")
        .update({ is_favorite: false })
        .eq("user_id", entry.userId)
        .eq("is_favorite", true);
      if (clearError) throw clearError;
    }

    const { error } = await supabase
      .from("trips")
      .update({ is_favorite: nextFavorite })
      .eq("id", tripId)
      .eq("user_id", entry.userId);
    if (error) throw error;
    return;
  }

  if (entry.target === "trip_day" && entry.operation === "create") {
    const tripId = String(resolveMappedId(payload.tripId, idMap));
    const dayId = String(payload.dayId);
    const { data, error } = await supabase
      .from("trip_days")
      .insert({
        trip_id: tripId,
        user_id: entry.userId,
        date: String(payload.date),
        city: String(payload.city),
        label: String(payload.label),
      })
      .select()
      .single();
    if (error) throw error;
    idMap.set(dayId, String(data.id));
    return;
  }

  if (entry.target === "trip_day" && entry.operation === "update") {
    const dayId = String(resolveMappedId(payload.dayId, idMap));
    const updates = payload.updates as Partial<TripDay>;
    const dbPayload: Partial<TripDayDb> = {};
    if (updates.date !== undefined) dbPayload.date = updates.date;
    if (updates.city !== undefined) dbPayload.city = updates.city;
    if (updates.label !== undefined) dbPayload.label = updates.label;
    const { error } = await supabase.from("trip_days").update(dbPayload).eq("id", dayId);
    if (error) throw error;
    return;
  }

  if (entry.target === "trip_day" && entry.operation === "delete") {
    const dayId = String(resolveMappedId(payload.dayId, idMap));
    await supabase.from("activities").delete().eq("day_id", dayId);
    const { error } = await supabase.from("trip_days").delete().eq("id", dayId);
    if (error) throw error;
    return;
  }

  if (entry.target === "activity" && entry.operation === "create") {
    const activity = payload.activity as Activity;
    const originalId = activity.id;
    const dbPayload = {
      ...mapActivityToDb({
        ...activity,
        dayId: String(resolveMappedId(activity.dayId, idMap)),
        tripId: String(resolveMappedId(activity.tripId, idMap)),
        userId: entry.userId,
      }),
    };
    const { data, error } = await supabase.from("activities").insert(dbPayload).select().single();
    if (error) throw error;
    idMap.set(originalId, String((data as ActivityDb).id));
    return;
  }

  if (entry.target === "activity" && entry.operation === "update") {
    const activityId = String(resolveMappedId(payload.activityId, idMap));
    const patch = payload.patch as Partial<Activity>;
    const { error } = await supabase.from("activities").update(mapActivityToDb(patch)).eq("id", activityId);
    if (error) throw error;
    return;
  }

  if (entry.target === "activity" && entry.operation === "delete") {
    const activityId = String(resolveMappedId(payload.activityId, idMap));
    const { error } = await supabase.from("activities").delete().eq("id", activityId);
    if (error) throw error;
    return;
  }

  if (entry.target === "activity_participants" && entry.operation === "update") {
    const activityId = String(resolveMappedId(payload.activityId, idMap));
    const userIds = Array.isArray(payload.userIds) ? payload.userIds.map(String) : [];
    const { error } = await supabase.rpc("set_activity_participants", { p_activity_id: activityId, p_user_ids: userIds });
    if (error) throw error;
    return;
  }

  if (entry.target === "activity_state" && entry.operation === "update") {
    const activityId = String(resolveMappedId(payload.activityId, idMap));
    const { error } = await supabase.from("activities").update({ state: payload.state }).eq("id", activityId);
    if (error) throw error;
    return;
  }

  if (entry.target === "activity_reorder" && entry.operation === "update") {
    const orderedActivityIds = Array.isArray(payload.orderedActivityIds)
      ? payload.orderedActivityIds.map((id, index) => ({
          id: String(resolveMappedId(id, idMap)),
          sort_order: index,
        }))
      : [];
    if (orderedActivityIds.length === 0) return;
    const { error } = await supabase.from("activities").upsert(orderedActivityIds);
    if (error) throw error;
    return;
  }

  if (entry.target === "packing_item") {
    const error = await writePackingChange(supabase as never, entry.operation, payload, idMap);
    if (error && !isMissingPackingTable(error)) throw error;
    return;
  }

  if (entry.target === "shopping_item") {
    const error = await writeShoppingChange(entry.operation, payload, idMap);
    if (error && !isMissingShoppingTable(error)) throw error;
    return;
  }

  if (entry.target === "reservation" && entry.operation === "create") {
    const reservation = payload.reservation as CriticalReservation & { tripId: string };
    const originalId = reservation.id;
    const { data, error } = await supabase
      .from("critical_reservations")
      .insert({
        trip_id: String(resolveMappedId(reservation.tripId, idMap)),
        user_id: entry.userId,
        title: reservation.title,
        booking_deadline: reservation.bookingDeadline,
        reservation_date: reservation.reservationDate,
        booking_link: reservation.bookingLink,
        urgency: reservation.urgency,
        status: reservation.status,
        price: reservation.price,
      })
      .select()
      .single();
    if (error) throw error;
    idMap.set(originalId, String((data as ReservationDb).id));
    return;
  }

  if (entry.target === "reservation" && entry.operation === "update") {
    const reservationId = String(resolveMappedId(payload.reservationId, idMap));
    const patch = payload.patch as Partial<CriticalReservation>;
    const dbPayload: Partial<ReservationDb> = {};
    if (patch.title !== undefined) dbPayload.title = patch.title;
    if (patch.bookingDeadline !== undefined) dbPayload.booking_deadline = patch.bookingDeadline;
    if (patch.reservationDate !== undefined) dbPayload.reservation_date = patch.reservationDate;
    if (patch.bookingLink !== undefined) dbPayload.booking_link = patch.bookingLink;
    if (patch.urgency !== undefined) dbPayload.urgency = patch.urgency;
    if (patch.status !== undefined) dbPayload.status = patch.status;
    if (patch.price !== undefined) dbPayload.price = patch.price;
    const { error } = await supabase.from("critical_reservations").update(dbPayload).eq("id", reservationId);
    if (error) throw error;
    return;
  }

  if (entry.target === "reservation" && entry.operation === "delete") {
    const reservationId = String(resolveMappedId(payload.reservationId, idMap));
    const { error } = await supabase.from("critical_reservations").delete().eq("id", reservationId);
    if (error) throw error;
    return;
  }

  if (entry.target === "activity_file" && entry.operation === "create") {
    const activityId = String(resolveMappedId(payload.activityId, idMap));
    const tripId = String(resolveMappedId(payload.tripId, idMap));
    const file = payload.file as File;
    const originalId = String(payload.fileId);
    const timestamp = Date.now();
    const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, "_");
    const filePath = `${entry.userId}/${activityId}/${timestamp}_${sanitizedFileName}`;

    const { error: storageError } = await supabase.storage.from("activity-files").upload(filePath, file);
    if (storageError) throw storageError;

    const { data: { publicUrl } } = supabase.storage.from("activity-files").getPublicUrl(filePath);
    const fileType = file.type.includes("pdf") ? "pdf" : file.type.includes("image") ? "image" : "other";

    const { data, error } = await supabase
      .from("activity_files")
      .insert({
        activity_id: activityId,
        trip_id: tripId,
        user_id: entry.userId,
        file_url: publicUrl,
        file_path: filePath,
        file_type: fileType,
        file_name: file.name,
      })
      .select()
      .single();
    if (error) throw error;
    idMap.set(originalId, String((data as ActivityFileDb).id));
    return;
  }

  if (entry.target === "activity_file" && entry.operation === "delete") {
    const fileId = String(resolveMappedId(payload.fileId, idMap));
    const { data: fileRow, error: fetchError } = await supabase
      .from("activity_files")
      .select("file_path, file_url")
      .eq("id", fileId)
      .single();
    if (fetchError) throw fetchError;

    await supabase.storage.from("activity-files").remove([String(fileRow.file_path)]);
    const { error } = await supabase.from("activity_files").delete().eq("id", fileId);
    if (error) throw error;
    await removeCachedDocument(String(fileRow.file_url));
    return;
  }

  if (entry.target === "file_focus_area" && entry.operation === "update") {
    const fileId = String(resolveMappedId(payload.fileId, idMap));
    const { error } = await supabase.from("activity_files").update({ focus_area: payload.focusArea }).eq("id", fileId);
    if (error) throw error;
  }
};

type SyncActions = Pick<Store, "syncPendingMutations">;

export function createSyncActions({ get }: StoreKernel): SyncActions {
  return {
    syncPendingMutations: async () => {
      if (!isOnline()) return;

      const pendingEntries = await listOfflineMutations();
      if (pendingEntries.length === 0) {
        await useOfflineStore.getState().refreshPendingCount();
        return;
      }

      useOfflineStore.getState().setSyncing(true);
      useOfflineStore.getState().setLastSyncError(null);
      const idMap = new Map<string, string>();

      for (const entry of pendingEntries) {
        if (entry.nextRetryAt > Date.now()) continue;

        try {
          await processQueueEntry(entry, idMap);
          await deleteOfflineMutation(entry.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Offline sync failed";
          console.error("Plania: sync conflict/failure", entry, error);
          useOfflineStore.getState().setLastSyncError(message);

          await enqueueOfflineMutation({
            ...entry,
            attempts: entry.attempts + 1,
            nextRetryAt: Date.now() + getRetryDelayMs(entry.attempts + 1),
            lastError: message,
          });
          await deleteOfflineMutation(entry.id);
          break;
        }
      }

      await useOfflineStore.getState().refreshPendingCount();
      useOfflineStore.getState().setSyncing(false);

      const activeTripId = get().activeTrip?.id;
      const nextActiveTripId = activeTripId ? (idMap.get(activeTripId) ?? activeTripId) : undefined;

      if (nextActiveTripId) {
        await get().fetchActiveTrip(nextActiveTripId, true);
      } else {
        await get().fetchAllTrips();
        await get().fetchActiveTrip(undefined, true);
      }
    },
  };
}
