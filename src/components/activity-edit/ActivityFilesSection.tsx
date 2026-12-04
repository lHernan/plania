"use client";

import { useEffect, useRef, useState } from "react";
import { FileText, Plus, Camera, Trash2, Loader2 } from "lucide-react";
import { useI18n } from "@/components/I18nProvider";
import { ActivityFile } from "@/lib/types";
import { cacheDocumentForOffline, getCachedDocumentAvailability, type DocumentOfflineStatus } from "@/lib/offline-documents";
import { useItineraryStore } from "@/store/use-itinerary-store";
import { useConfirmDialog } from "@/hooks/use-confirm-dialog";

export function ActivityFilesSection({ 
  activityId, 
  files = [],
  onPreview
}: { 
  activityId: string; 
  files?: ActivityFile[];
  onPreview: (file: ActivityFile) => void;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirmDialog();
  const uploadFile = useItineraryStore((s) => s.uploadActivityFile);
  const deleteFile = useItineraryStore((s) => s.deleteActivityFile);
  const loading = useItineraryStore((s) => s.loading);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [offlineStatuses, setOfflineStatuses] = useState<Record<string, DocumentOfflineStatus>>({});
  const [isOnline, setIsOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);

  useEffect(() => {
    let cancelled = false;

    const syncStatuses = async () => {
      const nextStatuses = await Promise.all(
        files.map(async (file) => [file.id, (await getCachedDocumentAvailability(file.fileUrl)) ? "available" : "unavailable"] as const)
      );

      if (cancelled) return;

      setOfflineStatuses((current) => {
        const updated: Record<string, DocumentOfflineStatus> = { ...current };
        for (const [fileId, status] of nextStatuses) {
          if (current[fileId] !== "pending") {
            updated[fileId] = status;
          }
        }
        return updated;
      });
    };

    void syncStatuses();

    const handleConnectionChange = () => {
      setIsOnline(navigator.onLine);
      void syncStatuses();
    };

    window.addEventListener("online", handleConnectionChange);
    window.addEventListener("offline", handleConnectionChange);

    return () => {
      cancelled = true;
      window.removeEventListener("online", handleConnectionChange);
      window.removeEventListener("offline", handleConnectionChange);
    };
  }, [files]);

  const handleOfflineDownload = async (file: ActivityFile) => {
    setOfflineStatuses((current) => ({ ...current, [file.id]: "pending" }));

    try {
      const cached = await cacheDocumentForOffline(file.fileUrl);
      setOfflineStatuses((current) => ({
        ...current,
        [file.id]: cached ? "available" : "failed",
      }));
    } catch {
      setOfflineStatuses((current) => ({ ...current, [file.id]: "failed" }));
    }
  };

  const handlePreview = (file: ActivityFile) => {
    if (offlineStatuses[file.id] !== "available" && isOnline) {
      void handleOfflineDownload(file);
    }

    onPreview(file);
  };

  const getOfflineBadgeCopy = (status: DocumentOfflineStatus) => {
    if (status === "available") return { label: t("offline_available"), tone: "bg-[var(--color-primary-subtle)] text-[var(--color-primary)]" };
    if (status === "pending") return { label: t("offline_caching"), tone: "bg-[var(--color-warning)]/10 text-[var(--color-warning)]" };
    if (status === "failed") return { label: t("offline_failed"), tone: "bg-[var(--color-danger)]/10 text-[var(--color-danger)]" };
    return {
      label: isOnline ? t("offline_not_cached") : t("offline_unavailable"),
      tone: "bg-[var(--color-surface-subtle)] text-[var(--color-text-secondary)]",
    };
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = e.target.files;
    if (!selectedFiles || selectedFiles.length === 0) return;

    for (let i = 0; i < selectedFiles.length; i++) {
      await uploadFile(activityId, selectedFiles[i]);
    }
    // Clear input
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  return (
    <div className="space-y-4">
      {dialog}
      <div className="flex items-center justify-between">
        <label className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] flex items-center gap-1">
          <FileText size={12} /> {t("attachments")}
        </label>
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={loading}
          className="text-[10px] font-black uppercase tracking-widest text-[var(--color-primary)] hover:text-[var(--color-primary-hover)] disabled:opacity-50 flex items-center gap-1 bg-[var(--color-primary-subtle)] px-3 py-1 rounded-full transition-all"
        >
          <Plus size={12} /> {t("add_file")}
        </button>
        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileChange}
          multiple
          accept="image/*,.pdf"
          className="hidden"
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {files.map((file) => (
          <div
            key={file.id}
            className="group relative bg-[var(--color-surface)] rounded-2xl p-3 border border-[var(--color-border)] border-[var(--color-border)] flex items-center gap-3 shadow-sm hover:shadow-md transition-all"
          >
            <div className={`size-10 rounded-xl flex items-center justify-center shrink-0 ${
              file.fileType === "pdf" ? "bg-[var(--color-danger)]/10 text-[var(--color-danger)]" : "bg-[var(--color-transport)]/10 text-[var(--color-transport)]"
            }`}>
              {file.fileType === "pdf" ? <FileText size={20} /> : <Camera size={20} />}
            </div>
            
            <div className="flex-1 min-w-0">
              <p className="text-xs font-bold text-[var(--color-text)] truncate pr-6" title={file.fileName}>
                {file.fileName}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <button
                  onClick={() => handlePreview(file)}
                  className="text-[10px] font-bold text-[var(--color-primary)] hover:underline uppercase tracking-wider"
                >
                  {t("view_file")}
                </button>
                <span className={`rounded-full px-2 py-1 text-[9px] font-black uppercase tracking-widest ${getOfflineBadgeCopy(offlineStatuses[file.id] ?? "unavailable").tone}`}>
                  {getOfflineBadgeCopy(offlineStatuses[file.id] ?? "unavailable").label}
                </span>
              </div>
            </div>

            <button
              onClick={() => handleOfflineDownload(file)}
              disabled={offlineStatuses[file.id] === "pending" || !isOnline}
              className="shrink-0 rounded-full border border-[var(--color-border)] px-2.5 py-1 text-[9px] font-black uppercase tracking-widest text-[var(--color-text-secondary)] transition-all hover:border-[var(--color-primary)]/30 hover:text-[var(--color-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {offlineStatuses[file.id] === "available" ? t("offline_ready_short") : t("download_offline")}
            </button>

            <button
              onClick={async (e) => {
                e.stopPropagation();
                if (await confirm({ message: t("confirm_delete_file") })) {
                  deleteFile(file.id);
                }
              }}
              className="absolute top-2 right-2 p-1 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] transition-colors opacity-0 group-hover:opacity-100"
            >
              <Trash2 size={12} />
            </button>
          </div>
        ))}
        
        {files.length === 0 && !loading && (
          <div className="col-span-full py-6 text-center rounded-2xl border-2 border-dashed border-[var(--color-border)] border-[var(--color-border)]">
            <p className="text-[10px] font-bold text-[var(--color-text-muted)] uppercase tracking-widest">
              {t("no_attachments_hint")}
            </p>
          </div>
        )}

        {loading && (
          <div className="col-span-full py-6 flex items-center justify-center">
            <Loader2 size={20} className="text-[var(--color-primary)] animate-spin" />
          </div>
        )}
      </div>
    </div>
  );
}
