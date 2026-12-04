import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { SHOPPING_TABLE, isMissingShoppingTable, isUuid, shoppingItemToDb } from "@/lib/shopping/db";
import { createOfflineId, loadOfflineTripCache, saveOfflineTripCache } from "@/lib/offline-state";
import type { TripPlan, TravelContext } from "@/lib/types";
import { resolvePreferredCurrency, withTripCurrency } from "@/lib/trip-currency";
import { isTripUndated } from "@/lib/trip-undated";
import { useAuthStore } from "@/store/use-auth-store";
import { buildTripSummaryFromPlan, buildSeedDays } from "@/store/itinerary/mapping";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";

/** The travel context a new trip is saved with: the given one, carrying a currency. */
function newTripContext(context?: TravelContext) {
  return withTripCurrency(context, resolvePreferredCurrency(useAuthStore.getState().user));
}

type TripCrudActions = Pick<Store, "createTrip" | "cloneTrip" | "loadTemplate" | "saveDraft" | "deleteTrip">;

export function createTripCrudActions({ set, get, writeState, enqueueMutation, queueCacheWrite }: StoreKernel): TripCrudActions {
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

  return {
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
  };
}
