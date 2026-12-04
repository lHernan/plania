import type { StoreApi } from "zustand";
import type { OfflineMutationQueueEntry } from "@/lib/offline-state";
import type { Store } from "@/store/use-itinerary-store";

/**
 * What the action slices share with the store: one instance per store, created inside its
 * create() call, so every slice writes through the same state, cache queue and offline queue.
 */
export type StoreKernel = {
  set: StoreApi<Store>["setState"];
  get: StoreApi<Store>["getState"];
  writeState: (updater: Partial<Store> | ((state: Store) => Partial<Store>)) => Promise<void>;
  enqueueMutation: (
    operation: OfflineMutationQueueEntry["operation"],
    target: OfflineMutationQueueEntry["target"],
    payload: OfflineMutationQueueEntry["payload"],
  ) => Promise<void>;
  /** Saves the current trips and active trip to the offline cache (after a rollback, for example). */
  persistCacheFromState: () => Promise<void>;
  /** Runs one cache read-change-save after the previous one finishes, so none undoes another. */
  queueCacheWrite: <T>(write: () => Promise<T>) => Promise<T>;
};
