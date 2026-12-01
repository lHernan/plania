import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { createOfflineId } from "@/lib/offline-state";
import type { TripDay } from "@/lib/types";
import { type TripDayDb, mapActivityToDb } from "@/store/itinerary/mapping";
import { isOnline } from "@/store/itinerary/runtime";

type DayActions = Pick<Store, "addTripDay" | "removeTripDay" | "updateTripDay" | "setActiveDay" | "setDayScroll" | "applyDayPlan">;

export function createDayActions({ set, get, writeState, enqueueMutation }: StoreKernel): DayActions {
  return {
    addTripDay: async (date, city, label) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return;

      const dayId = createOfflineId("day");
      const newDay: TripDay = {
        id: dayId,
        date,
        city,
        label,
        userId: String(activeTrip.userId ?? ""),
        activities: [],
      };

      await writeState((state) => ({
        activeTrip: state.activeTrip
          ? {
              ...state.activeTrip,
              days: [...state.activeTrip.days, newDay].sort((left, right) => left.date.localeCompare(right.date)),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("create", "trip_day", {
          tripId: activeTrip.id,
          dayId,
          date,
          city,
          label,
        });
        return;
      }

      const { error } = await supabase.from("trip_days").insert({
        trip_id: activeTrip.id,
        user_id: activeTrip.userId,
        date,
        city,
        label,
      });

      if (error) {
        set({ error: error.message });
      } else {
        await get().fetchActiveTrip(activeTrip.id);
      }
    },

    removeTripDay: async (dayId) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return;

      await writeState((state) => ({
        activeTrip: state.activeTrip
          ? {
              ...state.activeTrip,
              days: state.activeTrip.days.filter((day) => day.id !== dayId),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("delete", "trip_day", { dayId });
        return;
      }

      await supabase.from("activities").delete().eq("day_id", dayId);
      const { error } = await supabase.from("trip_days").delete().eq("id", dayId);
      if (error) {
        set({ error: error.message });
      }
    },

    updateTripDay: async (dayId, updates) => {
      await writeState((state) => ({
        activeTrip: state.activeTrip
          ? {
              ...state.activeTrip,
              days: state.activeTrip.days.map((day) => (day.id === dayId ? { ...day, ...updates } : day)),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("update", "trip_day", { dayId, updates });
        return;
      }

      const dbPayload: Partial<TripDayDb> = {};
      if (updates.date !== undefined) dbPayload.date = updates.date;
      if (updates.city !== undefined) dbPayload.city = updates.city;
      if (updates.label !== undefined) dbPayload.label = updates.label;
      const { error } = await supabase.from("trip_days").update(dbPayload).eq("id", dayId);
      if (error) set({ error: error.message });
    },

    setActiveDay: (activeDayId) => set({ activeDayId }),

    setDayScroll: (dayId, y) =>
      set((state) => ({ dayScrollY: { ...state.dayScrollY, [dayId]: y } })),

    applyDayPlan: async (ops) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return { ok: false, error: "No active trip" };
      if (!isOnline()) return { ok: false, error: "offline" };

      const originals = new Map(
        activeTrip.days.flatMap((day) => day.activities.map((activity) => [activity.id, { activity, dayId: day.id }] as const))
      );
      const applied: string[] = [];
      const restore = async () => {
        for (const activityId of applied) {
          const original = originals.get(activityId);
          if (!original) continue;
          await supabase.from("activities").update(mapActivityToDb({
            dayId: original.dayId,
            time: original.activity.time,
            durationMin: original.activity.durationMin,
            sort_order: original.activity.sort_order,
          })).eq("id", activityId);
        }
      };

      for (const update of ops.updates) {
        // Only these fields: notes, links, files and every other detail stay as they are.
        const { error } = await supabase.from("activities").update(mapActivityToDb(update.patch)).eq("id", update.activityId);
        if (error) {
          await restore();
          await get().fetchActiveTrip(activeTrip.id, true);
          return { ok: false, error: error.message };
        }
        applied.push(update.activityId);
      }

      if (ops.additions.length > 0) {
        const result = await get().addActivitiesBatch(ops.additions);
        if (!result.ok) {
          await restore();
          await get().fetchActiveTrip(activeTrip.id, true);
          return { ok: false, error: result.error };
        }
      }

      await get().fetchActiveTrip(activeTrip.id, true);
      return { ok: true };
    },
  };
}
