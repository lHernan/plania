import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";

type SharingActions = Pick<Store, "fetchSharedTrips" | "shareTrip" | "fetchTripShares" | "updateTripShareRole" | "revokeTripShare">;

export function createSharingActions({ set }: StoreKernel): SharingActions {
  return {
    fetchSharedTrips: async () => {
      const userId = getCurrentUserId();
      if (!userId || !isOnline()) return;

      try {
        const { data: { session } } = await supabase.auth.getSession();
        const headers = session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : undefined;
        
        const res = await fetch("/api/trips/shared", { headers });
        if (res.ok) {
          const data = await res.json();
          set({ sharedTrips: data.trips ?? [] });
        }
      } catch (error) {
        console.error("Plania: fetchSharedTrips error", error);
      }
    },

    shareTrip: async (tripId, email, role = "viewer") => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const headers: HeadersInit = { "Content-Type": "application/json" };
        if (session?.access_token) {
          headers["Authorization"] = `Bearer ${session.access_token}`;
        }

        const res = await fetch(`/api/trips/${tripId}/share`, {
          method: "POST",
          headers,
          body: JSON.stringify({ email, role }),
        });
        const data = await res.json();
        if (!res.ok) return { error: data.error ?? "Error al compartir" };
        return {};
      } catch {
        return { error: "Error de conexión" };
      }
    },

    fetchTripShares: async (tripId) => {
      set({ sharesLoading: true });
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const headers = session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : undefined;

        const res = await fetch(`/api/trips/${tripId}/shares`, { headers });
        if (res.ok) {
          const data = await res.json();
          set({ tripShares: data.shares ?? [], sharesLoading: false });
        } else {
          set({ sharesLoading: false });
        }
      } catch (error) {
        console.error("Plania: fetchTripShares error", error);
        set({ sharesLoading: false });
      }
    },

    updateTripShareRole: async (tripId, userId, role) => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const headers: HeadersInit = { "Content-Type": "application/json" };
        if (session?.access_token) {
          headers["Authorization"] = `Bearer ${session.access_token}`;
        }

        const res = await fetch(`/api/trips/${tripId}/shares/${userId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ role }),
        });
        if (res.ok) {
          set((state) => ({
            tripShares: state.tripShares.map((s) =>
              s.userId === userId ? { ...s, role } : s
            ),
          }));
        }
      } catch (error) {
        console.error("Plania: updateTripShareRole error", error);
      }
    },

    revokeTripShare: async (tripId, userId) => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const headers = session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : undefined;

        const res = await fetch(`/api/trips/${tripId}/shares/${userId}`, {
          method: "DELETE",
          headers,
        });
        if (res.ok) {
          set((state) => ({
            tripShares: state.tripShares.filter((s) => s.userId !== userId),
          }));
        }
      } catch (error) {
        console.error("Plania: revokeTripShare error", error);
      }
    },
  };
}
