import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import {
  isMissingPackingTable,
  packingListToRecords,
  recordsOf,
  savePackingMeta,
  writePackingChange,
  type PackingPatch,
} from "@/lib/packing-sync";
import type { OfflineMutationQueueEntry } from "@/lib/offline-state";
import type { PackingRecord } from "@/lib/types";
import { getCurrentUserId, isOnline } from "@/store/itinerary/runtime";

type PackingActions = Pick<Store, "replacePackingList" | "addPackingItem" | "togglePackingItem" | "assignPackingItem" | "removePackingItem">;

export function createPackingActions({ set, get, writeState, enqueueMutation }: StoreKernel): PackingActions {
  /**
   * Mirrors a packing change in Supabase (or the offline queue), like the shopping list: the
   * sample trip and trips loaded while the packing_items migration is missing stay on this device.
   */
  const syncPacking = async (operation: OfflineMutationQueueEntry["operation"], payload: Record<string, unknown>) => {
    if (get().activeTripIsDraft || !get().activeTrip?.packing?.remote) return;
    if (!isOnline()) {
      await enqueueMutation(operation, "packing_item", payload);
      return;
    }
    const error = await writePackingChange(supabase as never, operation, payload, new Map());
    if (error && !isMissingPackingTable(error)) set({ error: error.message ?? "Packing list sync failed" });
  };

  const writePackingItems = (update: (items: PackingRecord[]) => PackingRecord[]) =>
    writeState((current) => ({
      activeTrip: current.activeTrip?.packing
        ? { ...current.activeTrip, packing: { ...current.activeTrip.packing, items: update(current.activeTrip.packing.items) } }
        : current.activeTrip,
    }));

  const patchPackingItem = async (itemId: string, patch: PackingPatch) => {
    if (!get().activeTrip?.packing?.items.some((item) => item.id === itemId)) return;
    await writePackingItems((items) => items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)));
    await syncPacking("update", { itemId, patch });
  };

  return {
    replacePackingList: async (scope, list) => {
      const activeTrip = get().activeTrip;
      const ownerId = getCurrentUserId();
      if (!activeTrip?.packing || !ownerId) return;
      const previousIds = recordsOf(activeTrip.packing.items, scope, ownerId).map((item) => item.id);
      const nextItems = packingListToRecords(list, scope, ownerId);
      await writePackingItems((items) => [...items.filter((item) => !previousIds.includes(item.id)), ...nextItems]);
      savePackingMeta(activeTrip.id, scope, { generatedAt: list.generatedAt, weatherSummaries: list.weatherSummaries });
      if (previousIds.length > 0) await syncPacking("delete", { itemIds: previousIds });
      await syncPacking("create", { tripId: activeTrip.id, items: nextItems });
    },

    addPackingItem: async (scope, name) => {
      const activeTrip = get().activeTrip;
      const ownerId = getCurrentUserId();
      const trimmed = name.trim();
      if (!activeTrip?.packing || !ownerId || !trimmed) return;
      const current = recordsOf(activeTrip.packing.items, scope, ownerId);
      const firstCategory = current[0]?.category;
      if (firstCategory === undefined) return;
      const item: PackingRecord = {
        id: crypto.randomUUID(),
        name: trimmed,
        quantity: 1,
        reason: "Manually added",
        status: "pending",
        scope,
        category: firstCategory,
        ownerId: scope === "personal" ? ownerId : null,
        assignedTo: null,
        sortOrder: Math.max(...current.map((entry) => entry.sortOrder)) + 1,
      };
      await writePackingItems((items) => [...items, item]);
      await syncPacking("create", { tripId: activeTrip.id, items: [item] });
    },

    togglePackingItem: async (itemId) => {
      const item = get().activeTrip?.packing?.items.find((entry) => entry.id === itemId);
      if (!item) return;
      await patchPackingItem(itemId, { status: item.status === "packed" ? "pending" : "packed" });
    },

    assignPackingItem: async (itemId, userId) => {
      const item = get().activeTrip?.packing?.items.find((entry) => entry.id === itemId);
      if (!item || item.scope !== "shared") return;
      await patchPackingItem(itemId, { assignedTo: userId });
    },

    removePackingItem: async (itemId) => {
      if (!get().activeTrip?.packing?.items.some((item) => item.id === itemId)) return;
      await writePackingItems((items) => items.filter((item) => item.id !== itemId));
      await syncPacking("delete", { itemIds: [itemId] });
    },
  };
}
