import { supabase } from "@/lib/supabase";
import { SHOPPING_TABLE, shoppingItemToDb, shoppingPatchToDb } from "@/lib/shopping/db";
import type { OfflineMutationQueueEntry } from "@/lib/offline-state";
import type { ShoppingItem } from "@/lib/types";

/** Set when Supabase has no shopping_items table yet: the list then stays on this device. */
let shoppingTableMissing = false;

export const isShoppingTableMissing = () => shoppingTableMissing;
export const setShoppingTableMissing = (missing: boolean) => {
  shoppingTableMissing = missing;
};

export type DbWriteError = { code?: string; message?: string } | null;

/** One shopping list change in Supabase; the same code serves live writes and the offline replay. */
export async function writeShoppingChange(
  operation: OfflineMutationQueueEntry["operation"],
  payload: Record<string, unknown>,
  idMap: Map<string, string>,
): Promise<DbWriteError> {
  if (operation === "create") {
    const tripId = String(payload.tripId);
    const items = (payload.items as ShoppingItem[]) ?? [];
    const rows = items.map((item) => shoppingItemToDb(item, idMap.get(tripId) ?? tripId));
    // Upsert: replaying a create that already reached the server must not fail.
    const { error } = await supabase.from(SHOPPING_TABLE).upsert(rows);
    return error;
  }
  const itemId = String(payload.itemId);
  if (operation === "update") {
    const { error } = await supabase.from(SHOPPING_TABLE).update(shoppingPatchToDb(payload.patch as Partial<ShoppingItem>)).eq("id", itemId);
    return error;
  }
  const { error } = await supabase.from(SHOPPING_TABLE).delete().eq("id", itemId);
  return error;
}
