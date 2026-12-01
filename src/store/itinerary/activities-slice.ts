import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { loadActivityParticipants, withParticipants } from "@/lib/activity-participants";
import { createOfflineId, isOfflineId } from "@/lib/offline-state";
import type { Activity, ActivityState } from "@/lib/types";
import { mapActivityToDb, withUniformOrigin, sortActivities } from "@/store/itinerary/mapping";
import { isOnline } from "@/store/itinerary/runtime";

type ActivityActions = Pick<Store, "addActivity" | "updateActivityState" | "patchActivity" | "setActivityParticipants" | "refreshActivityParticipants" | "removeActivity" | "reorderActivities" | "reorderActivitiesToOrder" | "toggleBooking" | "duplicateActivity" | "addActivitiesBatch" | "addImportedActivities">;

export function createActivityActions({ set, get, writeState, enqueueMutation }: StoreKernel): ActivityActions {
  return {
    addActivity: async (activity) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return;

      const newActivity: Activity = {
        ...activity,
        id: createOfflineId("activity"),
        tripId: activeTrip.id,
        userId: String(activeTrip.userId ?? ""),
      };

      await writeState((state) => ({
        activeTrip: state.activeTrip
          ? {
              ...state.activeTrip,
              days: state.activeTrip.days.map((day) =>
                day.id === activity.dayId
                  ? { ...day, activities: sortActivities([...day.activities, newActivity]) }
                  : day
              ),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("create", "activity", { activity: newActivity });
        return;
      }

      const { error } = await supabase.from("activities").insert({
        ...mapActivityToDb(newActivity),
        trip_id: activeTrip.id,
        user_id: activeTrip.userId,
      });
      if (error) set({ error: error.message });
      else await get().fetchActiveTrip(activeTrip.id, true);
    },

    updateActivityState: async (dayId, activityId, state) => {
      const previousState = get()
        .activeTrip?.days.find((day) => day.id === dayId)
        ?.activities.find((activity) => activity.id === activityId)?.state;

      const applyState = (nextState: ActivityState) =>
        writeState((current) => ({
          activeTrip: current.activeTrip
            ? {
                ...current.activeTrip,
                days: current.activeTrip.days.map((day) =>
                  day.id === dayId
                    ? {
                        ...day,
                        activities: day.activities.map((activity) =>
                          activity.id === activityId ? { ...activity, state: nextState } : activity
                        ),
                      }
                    : day
                ),
              }
            : null,
        }));

      await applyState(state);

      if (!isOnline()) {
        await enqueueMutation("update", "activity_state", { dayId, activityId, state });
        return true;
      }

      const { error } = await supabase.from("activities").update({ state }).eq("id", activityId);
      if (error) {
        // Roll back only this activity, without setting the global error that replaces the trip screen.
        console.warn("Failed to update activity state:", error.message);
        if (previousState) await applyState(previousState);
        return false;
      }
      return true;
    },

    patchActivity: async (dayId, activityId, patch) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((day) =>
                day.id === dayId
                  ? {
                      ...day,
                      activities: day.activities.map((activity) =>
                        activity.id === activityId ? { ...activity, ...patch } : activity
                      ),
                    }
                  : day
              ),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("update", "activity", { dayId, activityId, patch });
        return;
      }

      const { error } = await supabase.from("activities").update(mapActivityToDb(patch)).eq("id", activityId);
      if (error) set({ error: error.message });
    },

    setActivityParticipants: async (dayId, activityId, userIds) => {
      const nextIds = [...new Set(userIds)];
      const previousIds = get()
        .activeTrip?.days.find((day) => day.id === dayId)
        ?.activities.find((activity) => activity.id === activityId)?.participantIds ?? [];

      const apply = (participantIds: string[]) =>
        writeState((current) => ({
          activeTrip: current.activeTrip
            ? {
                ...current.activeTrip,
                days: current.activeTrip.days.map((day) =>
                  day.id === dayId
                    ? {
                        ...day,
                        activities: day.activities.map((activity) =>
                          activity.id === activityId ? { ...activity, participantIds } : activity
                        ),
                      }
                    : day
                ),
              }
            : null,
        }));

      await apply(nextIds);

      // An activity created offline has no server id yet: the queue resolves it after its create.
      if (!isOnline() || isOfflineId(activityId)) {
        await enqueueMutation("update", "activity_participants", { dayId, activityId, userIds: nextIds });
        return true;
      }

      const { error } = await supabase.rpc("set_activity_participants", { p_activity_id: activityId, p_user_ids: nextIds });
      if (error) {
        console.warn("Failed to update activity participants:", error.message);
        await apply(previousIds);
        return false;
      }
      return true;
    },

    refreshActivityParticipants: async (tripId) => {
      if (get().activeTrip?.id !== tripId) return;
      const participants = await loadActivityParticipants(supabase as never, tripId);
      // A failed read keeps what is on screen; another trip opened meanwhile is left alone.
      if (!participants || get().activeTrip?.id !== tripId) return;
      await writeState((current) => {
        if (!current.activeTrip || current.activeTrip.id !== tripId) return {};
        // Activities created offline are not on the server yet: their queued assignment stays.
        const offline = new Map<string, string[]>();
        for (const day of current.activeTrip.days) {
          for (const activity of day.activities) if (isOfflineId(activity.id)) offline.set(activity.id, activity.participantIds ?? []);
        }
        for (const [activityId, userIds] of offline) participants.set(activityId, userIds);
        return { activeTrip: { ...current.activeTrip, days: withParticipants(current.activeTrip.days, participants) } };
      });
    },

    removeActivity: async (dayId, activityId) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((day) =>
                day.id === dayId
                  ? { ...day, activities: day.activities.filter((activity) => activity.id !== activityId) }
                  : day
              ),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("delete", "activity", { dayId, activityId });
        return;
      }

      const { error } = await supabase.from("activities").delete().eq("id", activityId);
      if (error) set({ error: error.message });
    },

    reorderActivities: async (dayId, sourceId, targetId) => {
      const day = get().activeTrip?.days.find((item) => item.id === dayId);
      if (!day) return;
      const activities = [...day.activities];
      const sourceIndex = activities.findIndex((activity) => activity.id === sourceId);
      const targetIndex = activities.findIndex((activity) => activity.id === targetId);
      if (sourceIndex === -1 || targetIndex === -1) return;

      const [moved] = activities.splice(sourceIndex, 1);
      activities.splice(targetIndex, 0, moved);
      const orderedActivities = activities.map((activity, index) => ({ ...activity, sort_order: index }));

      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((item) =>
                item.id === dayId ? { ...item, activities: orderedActivities } : item
              ),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("update", "activity_reorder", {
          dayId,
          orderedActivityIds: orderedActivities.map((activity) => activity.id),
        });
        return;
      }

      const { error } = await supabase
        .from("activities")
        .upsert(orderedActivities.map((activity, index) => ({ id: activity.id, sort_order: index })));
      if (error) set({ error: error.message });
    },

    reorderActivitiesToOrder: async (dayId, orderedActivityIds) => {
      const day = get().activeTrip?.days.find((item) => item.id === dayId);
      if (!day || orderedActivityIds.length !== day.activities.length) return;

      const activityMap = new Map(day.activities.map((activity) => [activity.id, activity]));
      if (
        new Set(orderedActivityIds).size !== day.activities.length ||
        orderedActivityIds.some((activityId) => !activityMap.has(activityId))
      ) return;

      const orderedActivities = orderedActivityIds.map((activityId, index) => ({
        ...activityMap.get(activityId)!,
        sort_order: index,
      }));

      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((item) =>
                item.id === dayId ? { ...item, activities: orderedActivities } : item
              ),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("update", "activity_reorder", {
          dayId,
          orderedActivityIds,
        });
        return;
      }

      const { error } = await supabase
        .from("activities")
        .upsert(orderedActivities.map((activity) => ({ id: activity.id, sort_order: activity.sort_order })));
      if (error) set({ error: error.message });
    },

    toggleBooking: async (bookingId) => {
      const booking = get().activeTrip?.criticalReservations.find((item) => item.id === bookingId);
      if (!booking) return;

      const status = booking.status === "booked" ? "pending" : "booked";
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              criticalReservations: current.activeTrip.criticalReservations.map((reservation) =>
                reservation.id === bookingId ? { ...reservation, status } : reservation
              ),
            }
          : null,
      }));

      // The sample trip lives on this device until it is saved (its id is not a database id).
      if (get().activeTripIsDraft) return;

      if (!isOnline()) {
        await enqueueMutation("update", "reservation", {
          reservationId: bookingId,
          patch: { status },
        });
        return;
      }

      const { error } = await supabase.from("critical_reservations").update({ status }).eq("id", bookingId);
      if (error) set({ error: error.message });
    },

    duplicateActivity: async (dayId, activityId) => {
      const activity = get().activeTrip?.days.find((day) => day.id === dayId)?.activities.find((item) => item.id === activityId);
      if (!activity) return;

      await get().addActivity({
        dayId,
        city: activity.city,
        title: `${activity.title} (Copy)`,
        time: activity.time,
        durationMin: activity.durationMin,
        notes: activity.notes,
        location: activity.location,
        mapsUrl: activity.mapsUrl,
        reservationUrl: activity.reservationUrl,
        expectedCost: activity.expectedCost,
        category: activity.category,
        priority: activity.priority,
        state: "pending",
        sort_order: activity.sort_order + 1,
        files: [],
      });
    },

    addActivitiesBatch: async (activities) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return { ok: false, error: "No active trip" };
      if (!isOnline()) return { ok: false, error: "offline" };
      if (activities.length === 0) return { ok: true, ids: [] };

      const created: Activity[] = activities.map((activity) => ({
        ...activity,
        id: crypto.randomUUID(),
        tripId: activeTrip.id,
        userId: String(activeTrip.userId ?? ""),
      }));
      const createdIds = new Set(created.map((a) => a.id));

      await writeState((state) => ({
        activeTrip: state.activeTrip
          ? {
              ...state.activeTrip,
              days: state.activeTrip.days.map((day) => {
                const additions = created.filter((a) => a.dayId === day.id);
                return additions.length ? { ...day, activities: sortActivities([...day.activities, ...additions]) } : day;
              }),
            }
          : null,
      }));

      const { error } = await supabase.from("activities").insert(
        withUniformOrigin(created.map((activity) => ({
          ...mapActivityToDb(activity),
          id: activity.id,
          trip_id: activeTrip.id,
          user_id: activeTrip.userId,
        })))
      );

      if (error) {
        // All-or-nothing: a failed batch never leaves a partial itinerary behind.
        await writeState((state) => ({
          activeTrip: state.activeTrip
            ? {
                ...state.activeTrip,
                days: state.activeTrip.days.map((day) => ({
                  ...day,
                  activities: day.activities.filter((a) => !createdIds.has(a.id)),
                })),
              }
            : null,
        }));
        return { ok: false, error: error.message };
      }

      await get().fetchActiveTrip(activeTrip.id, true);
      return { ok: true, ids: created.map((a) => a.id) };
    },

    addImportedActivities: async (dayId, activities) => {
      for (const [index, activity] of activities.entries()) {
        await get().addActivity({
          ...activity,
          dayId,
          sort_order: 10_000 + index,
        });
      }
    },
  };
}
