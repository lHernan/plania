import type { StoreKernel } from "@/store/itinerary/kernel";
import type { Store } from "@/store/use-itinerary-store";
import { supabase } from "@/lib/supabase";
import { createOfflineId } from "@/lib/offline-state";
import { removeCachedDocument } from "@/lib/offline-documents";
import type { ActivityFile } from "@/lib/types";
import { isOnline } from "@/store/itinerary/runtime";

type FileActions = Pick<Store, "uploadActivityFile" | "deleteActivityFile" | "setFileFocusArea">;

export function createFileActions({ set, get, writeState, enqueueMutation }: StoreKernel): FileActions {
  return {
    uploadActivityFile: async (activityId, file) => {
      const activeTrip = get().activeTrip;
      if (!activeTrip) return;

      const tempFile: ActivityFile = {
        id: createOfflineId("file"),
        activityId,
        tripId: activeTrip.id,
        userId: String(activeTrip.userId ?? ""),
        fileUrl: URL.createObjectURL(file),
        filePath: "",
        fileType: file.type.includes("pdf") ? "pdf" : file.type.includes("image") ? "image" : "other",
        fileName: file.name,
        createdAt: new Date().toISOString(),
      };

      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((day) => ({
                ...day,
                activities: day.activities.map((activity) =>
                  activity.id === activityId
                    ? { ...activity, files: [...(activity.files ?? []), tempFile] }
                    : activity
                ),
              })),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("create", "activity_file", {
          fileId: tempFile.id,
          activityId,
          tripId: activeTrip.id,
          file,
        });
        return;
      }

      const timestamp = Date.now();
      const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9.-]/g, "_");
      const filePath = `${activeTrip.userId}/${activityId}/${timestamp}_${sanitizedFileName}`;
      const { error: storageError } = await supabase.storage.from("activity-files").upload(filePath, file);
      if (storageError) {
        set({ error: storageError.message });
        return;
      }

      const { data: { publicUrl } } = supabase.storage.from("activity-files").getPublicUrl(filePath);
      const { error } = await supabase.from("activity_files").insert({
        activity_id: activityId,
        trip_id: activeTrip.id,
        user_id: activeTrip.userId,
        file_url: publicUrl,
        file_path: filePath,
        file_type: tempFile.fileType,
        file_name: file.name,
      });
      if (error) set({ error: error.message });
      else await get().fetchActiveTrip(activeTrip.id, true);
    },

    deleteActivityFile: async (fileId) => {
      const currentFile = get().activeTrip?.days
        .flatMap((day) => day.activities)
        .flatMap((activity) => activity.files ?? [])
        .find((file) => file.id === fileId);

      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((day) => ({
                ...day,
                activities: day.activities.map((activity) => ({
                  ...activity,
                  files: (activity.files ?? []).filter((file) => file.id !== fileId),
                })),
              })),
            }
          : null,
      }));

      if (currentFile) {
        await removeCachedDocument(currentFile.fileUrl);
      }

      if (!isOnline()) {
        await enqueueMutation("delete", "activity_file", { fileId });
        return;
      }

      const { data: file, error: fetchError } = await supabase
        .from("activity_files")
        .select("file_path, file_url")
        .eq("id", fileId)
        .single();
      if (fetchError) {
        set({ error: fetchError.message });
        return;
      }

      await supabase.storage.from("activity-files").remove([String(file.file_path)]);
      const { error } = await supabase.from("activity_files").delete().eq("id", fileId);
      if (error) set({ error: error.message });
    },

    setFileFocusArea: async (fileId, focusArea) => {
      await writeState((current) => ({
        activeTrip: current.activeTrip
          ? {
              ...current.activeTrip,
              days: current.activeTrip.days.map((day) => ({
                ...day,
                activities: day.activities.map((activity) => ({
                  ...activity,
                  files: (activity.files ?? []).map((file) =>
                    file.id === fileId ? { ...file, focusArea: focusArea ?? undefined } : file
                  ),
                })),
              })),
            }
          : null,
      }));

      if (!isOnline()) {
        await enqueueMutation("update", "file_focus_area", { fileId, focusArea });
        return;
      }

      const { error } = await supabase.from("activity_files").update({ focus_area: focusArea }).eq("id", fileId);
      if (error) set({ error: error.message });
    },
  };
}
