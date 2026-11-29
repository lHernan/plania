import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { isMissingShoppingTable, isUuid } from "@/lib/shopping/db";
import type { OfflineMutationQueueEntry } from "@/lib/offline-state";
import { isOnline } from "@/store/itinerary/runtime";
import { isShoppingTableMissing, writeShoppingChange } from "@/store/itinerary/shopping-sync";

type ShoppingActions = Pick<Store, "addShoppingItems" | "toggleShoppingItemStatus" | "updateShoppingItem" | "removeShoppingItem" | "ignoreShoppingSuggestion">;

export function createShoppingActions({ set, get, writeState, enqueueMutation }: StoreKernel): ShoppingActions {
  /**
   * Mirrors a shopping list change in Supabase (or the offline queue). The sample trip stays
   * on this device, and so does everything while the shopping_items migration is missing.
   */
  const syncShopping = async (operation: OfflineMutationQueueEntry["operation"], payload: Record<string, unknown>) => {
    if (get().activeTripIsDraft || isShoppingTableMissing()) return;
    if (!isOnline()) {
      await enqueueMutation(operation, "shopping_item", payload);
      return;
    }
    const error = await writeShoppingChange(operation, payload, new Map());
    // A missing table only means the migration is pending: the change stays on this device.
    if (error && !isMissingShoppingTable(error)) set({ error: error.message ?? "Shopping list sync failed" });
  };

  return {
    addShoppingItems: async (items) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return;
      const existingKeys = new Set(activeTrip.shoppingItems.map((item) => item.name.trim().toLowerCase()));
      const nextItems = items
        .filter((item) => !existingKeys.has(item.name.trim().toLowerCase()))
        .map((item) => ({
          ...item,
          // A real UUID from the start: it is the row id in Supabase, online or replayed later.
          id: item.id && isUuid(item.id) ? item.id : crypto.randomUUID(),
          status: item.status || "pending",
        }));
      if (nextItems.length === 0) return;

      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? { ...current.activeTrip, shoppingItems: [...current.activeTrip.shoppingItems, ...nextItems] }
          : null,
      }));
      await syncShopping("create", { tripId: activeTrip.id, items: nextItems });
    },

    toggleShoppingItemStatus: async (itemId) => {
      const item = get().activeTrip?.shoppingItems.find((entry) => entry.id === itemId);
      if (!item) return;
      const status = item.status === "purchased" ? "pending" : "purchased";
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              shoppingItems: current.activeTrip.shoppingItems.map((entry) => (entry.id === itemId ? { ...entry, status } : entry)),
            }
          : null,
      }));
      await syncShopping("update", { itemId, patch: { status } });
    },

    updateShoppingItem: async (itemId, patch) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              shoppingItems: current.activeTrip.shoppingItems.map((item) =>
                item.id === itemId ? { ...item, ...patch } : item
              ),
            }
          : null,
      }));
      await syncShopping("update", { itemId, patch });
    },

    removeShoppingItem: async (itemId) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              shoppingItems: current.activeTrip.shoppingItems.filter((item) => item.id !== itemId),
            }
          : null,
      }));
      await syncShopping("delete", { itemId });
    },

    ignoreShoppingSuggestion: async (ignoreKey) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              ignoredShoppingSuggestionKeys: current.activeTrip.ignoredShoppingSuggestionKeys.includes(ignoreKey)
                ? current.activeTrip.ignoredShoppingSuggestionKeys
                : [...current.activeTrip.ignoredShoppingSuggestionKeys, ignoreKey],
            }
          : null,
      }));
    },
  };
}
