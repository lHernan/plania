import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { createOfflineId } from "@/lib/offline-state";
import type { CriticalReservation } from "@/lib/types";
import type { ReservationDb } from "@/store/itinerary/mapping";
import { isOnline } from "@/store/itinerary/runtime";

type ReservationActions = Pick<Store, "addReservation" | "patchReservation" | "removeReservation">;

export function createReservationActions({ set, get, writeState, enqueueMutation }: StoreKernel): ReservationActions {
  return {
    addReservation: async (reservation) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return;

      const newReservation: CriticalReservation = {
        id: createOfflineId("reservation"),
        userId: String(activeTrip.userId ?? ""),
        ...reservation,
      };

      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              criticalReservations: [...current.activeTrip.criticalReservations, newReservation],
            }
          : null,
      }));

      // The sample trip lives on this device until it is saved (its id is not a database id).
      if (get().activeTripIsDraft) return;

      if (!isOnline()) {
        await enqueueMutation("create", "reservation", {
          reservation: {
            ...newReservation,
            tripId: activeTrip.id,
          },
        });
        return;
      }

      const { error } = await supabase.from("critical_reservations").insert({
        trip_id: activeTrip.id,
        user_id: activeTrip.userId,
        title: reservation.title,
        booking_deadline: reservation.bookingDeadline,
        reservation_date: reservation.reservationDate,
        booking_link: reservation.bookingLink,
        urgency: reservation.urgency,
        status: reservation.status,
        price: reservation.price,
      });
      if (error) set({ error: error.message });
      else await get().fetchActiveTrip(activeTrip.id, true);
    },

    patchReservation: async (reservationId, patch) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              criticalReservations: current.activeTrip.criticalReservations.map((reservation) =>
                reservation.id === reservationId ? { ...reservation, ...patch } : reservation
              ),
            }
          : null,
      }));

      // The sample trip lives on this device until it is saved (its id is not a database id).
      if (get().activeTripIsDraft) return;

      if (!isOnline()) {
        await enqueueMutation("update", "reservation", { reservationId, patch });
        return;
      }

      const dbPayload: Partial<ReservationDb> = {};
      if (patch.title !== undefined) dbPayload.title = patch.title;
      if (patch.bookingDeadline !== undefined) dbPayload.booking_deadline = patch.bookingDeadline;
      if (patch.reservationDate !== undefined) dbPayload.reservation_date = patch.reservationDate;
      if (patch.bookingLink !== undefined) dbPayload.booking_link = patch.bookingLink;
      if (patch.urgency !== undefined) dbPayload.urgency = patch.urgency;
      if (patch.status !== undefined) dbPayload.status = patch.status;
      if (patch.price !== undefined) dbPayload.price = patch.price;
      const { error } = await supabase.from("critical_reservations").update(dbPayload).eq("id", reservationId);
      if (error) set({ error: error.message });
    },

    removeReservation: async (reservationId) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              criticalReservations: current.activeTrip.criticalReservations.filter((reservation) => reservation.id !== reservationId),
            }
          : null,
      }));

      // The sample trip lives on this device until it is saved (its id is not a database id).
      if (get().activeTripIsDraft) return;

      if (!isOnline()) {
        await enqueueMutation("delete", "reservation", { reservationId });
        return;
      }

      const { error } = await supabase.from("critical_reservations").delete().eq("id", reservationId);
      if (error) set({ error: error.message });
    },
  };
}
