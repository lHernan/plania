import { useAuthStore } from "@/store/use-auth-store";

export function getCurrentUserId() {
  return useAuthStore.getState().user?.id ?? null;
}

export function isOnline() {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}
