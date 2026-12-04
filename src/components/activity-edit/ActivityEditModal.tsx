"use client";

import { useState } from "react";
import { motion } from "framer-motion";
import { Clock3, MapPin, CreditCard, FileText, Plus, Trash2, X, Users, ReceiptText } from "lucide-react";
import { useI18n } from "@/components/I18nProvider";
import { Activity, ActivityCategory, ActivityFile, TripMember } from "@/lib/types";
import { currencySymbol } from "@/lib/trip-currency";
import { ParticipantPicker } from "@/components/members/ParticipantPicker";
import { payersLabel, personNamer } from "@/components/expenses/expense-ui";
import { formatCents } from "@/lib/expenses/money";
import type { Expense } from "@/lib/expenses/types";
import { CATEGORY_STYLES } from "@/components/SortableActivityCard";
import { ActivityFilesSection } from "@/components/activity-edit/ActivityFilesSection";

/** An empty or invalid actual cost clears it. */
function parseActualCost(value: string): number | null {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function ActivityEditModal({
  activity,
  currency,
  onClose,
  onSave,
  onDelete,
  onDuplicate,
  onPreviewFile,
  members = [],
  currentUserId = null,
  canAssign = false,
  onSaveParticipants,
  expenses = [],
  onAddExpense,
  onOpenExpense,
}: {
  /** Expenses linked to this activity (shown with onAddExpense). */
  expenses?: Expense[];
  /** Opens the Expenses section with a new expense for this activity; without it there is no expenses block. */
  onAddExpense?: () => void;
  onOpenExpense?: (expense: Expense) => void;
  activity: Activity;
  /** The trip currency the costs are entered in. */
  currency: string;
  onClose: () => void;
  onSave: (updates: Partial<Activity>) => void;
  /** The trip members an activity can be assigned to; the picker shows with two or more. */
  members?: TripMember[];
  currentUserId?: string | null;
  /** Owner or editor: who may change an assignment (others only see it). */
  canAssign?: boolean;
  /** Called on save only when the assignment changed (empty = shared with everyone). */
  onSaveParticipants?: (userIds: string[]) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onPreviewFile: (file: ActivityFile) => void;
}) {
  const { lang, t } = useI18n();
  const symbol = currencySymbol(currency, lang);
  const [localTitle, setLocalTitle] = useState(activity.title);
  const [localTime, setLocalTime] = useState(activity.time);
  const [localDuration, setLocalDuration] = useState(activity.durationMin);
  const [localCategory, setLocalCategory] = useState<ActivityCategory>(activity.category);
  const [localCost, setLocalCost] = useState(activity.expectedCost || 0);
  // Text so it can stay empty; only sent when the user touched it.
  const [localActual, setLocalActual] = useState(activity.actualCost != null ? String(activity.actualCost) : "");
  const [actualTouched, setActualTouched] = useState(false);
  const actualCostInputId = `actual-cost-${activity.id}`;
  const [localLocation, setLocalLocation] = useState(activity.location || "");
  const [localNotes, setLocalNotes] = useState(activity.notes || "");
  const initialParticipants = activity.participantIds ?? [];
  const [localParticipants, setLocalParticipants] = useState<string[]>(initialParticipants);
  const participantsChanged =
    localParticipants.length !== initialParticipants.length || localParticipants.some((id) => !initialParticipants.includes(id));

  const categories = Object.keys(CATEGORY_STYLES) as ActivityCategory[];

  return (
    <div className="fixed inset-0 z-[60] flex items-end md:items-center justify-center md:p-6" onClick={onClose}>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="absolute inset-0 bg-[var(--color-text)]/40 backdrop-blur-sm"
      />
      
      <motion.div
        initial={{ y: "100%" }}
        animate={{ y: 0 }}
        exit={{ y: "100%" }}
        transition={{ type: "spring", damping: 25, stiffness: 200 }}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-2xl bg-white dark:bg-[var(--color-bg)] rounded-t-2xl md:rounded-2xl shadow-2xl flex flex-col max-h-[85dvh] overflow-hidden"
      >
        <button onClick={onClose} className="absolute top-6 right-6 p-2 rounded-full bg-[var(--color-surface-subtle)] hover:bg-[var(--color-surface-subtle)] transition-colors z-[60] hidden md:block"><X size={20} className="text-[var(--color-text-muted)]" /></button>
        <button onClick={onClose} className="absolute top-4 right-4 p-2 rounded-full bg-[var(--color-surface-subtle)] hover:bg-[var(--color-surface-subtle)] transition-colors z-[60] md:hidden flex items-center justify-center shadow-lg"><X size={16} className="text-[var(--color-text-muted)]" /></button>
        <div className="flex-1 overflow-y-auto px-6 py-8 md:px-10 scrollbar-hide">
          <div className="flex justify-center mb-6 md:hidden">
            <div className="w-12 h-1.5 rounded-full bg-[var(--color-border)]" />
          </div>

          <div className="space-y-8">
            {/* Title & Category Row */}
            <div>
              <input
                value={localTitle}
                onChange={(e) => setLocalTitle(e.target.value)}
                className="w-full bg-transparent text-2xl font-black text-[var(--color-text)] placeholder:text-[var(--color-text-muted)] outline-none pb-2 border-b-2 border-transparent focus:border-[var(--color-primary)]/30 transition-all font-sans"
                placeholder={t("adventure_title_placeholder")}
              />
            </div>

            {/* Editable Category Pills */}
            <div className="flex gap-2 overflow-x-auto pb-4 scrollbar-hide snap-x">
              {categories.map((cat) => {
                const isSel = localCategory === cat;
                const conf = CATEGORY_STYLES[cat];
                const Icon = conf.icon;
                return (
                  <button
                    key={cat}
                    onClick={() => setLocalCategory(cat)}
                    className={`snap-center flex items-center gap-2 px-4 py-2.5 rounded-full whitespace-nowrap transition-all border ${
                      isSel 
                        ? `${conf.bg} ${conf.color} border-transparent shadow-sm ring-2 ring-[var(--color-primary)]/20 ring-offset-2 ring-offset-white` 
                        : "bg-[var(--color-surface-subtle)] border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-subtle)]"
                    }`}
                  >
                    <Icon size={14} strokeWidth={isSel ? 3 : 2} />
                    <span className="text-xs font-bold uppercase tracking-wider">{t(cat)}</span>
                  </button>
                );
              })}
            </div>

            {/* Time & Duration */}
            <div className="grid grid-cols-2 gap-4">
              <div className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)] border-[var(--color-border)]">
                <label className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mb-2 flex items-center gap-1"><Clock3 size={12}/> {t("time")}</label>
                <input
                  type="time"
                  value={localTime}
                  onChange={(e) => setLocalTime(e.target.value)}
                  className="w-full bg-transparent text-xl font-black tabular-nums border-none p-0 outline-none focus:ring-0 text-[var(--color-text)]"
                />
              </div>
              <div className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)] border-[var(--color-border)]">
                <label className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mb-2 block">{t("duration_mins")}</label>
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    value={localDuration}
                    onChange={(e) => setLocalDuration(parseInt(e.target.value) || 0)}
                    className="w-full bg-transparent text-xl font-black tabular-nums border-none p-0 outline-none focus:ring-0 text-[var(--color-text)]"
                  />
                  <span className="text-[10px] font-black text-[var(--color-text-muted)]">{t("mins_short")}</span>
                </div>
              </div>
            </div>

            {/* Location & Cost */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)] border-[var(--color-border)]">
                <label className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mb-2 flex items-center gap-1"><MapPin size={12}/> {t("location")}</label>
                <input
                  type="text"
                  value={localLocation}
                  onChange={(e) => setLocalLocation(e.target.value)}
                  placeholder={t("location_placeholder")}
                  className="w-full bg-transparent text-sm font-bold border-none p-0 outline-none focus:ring-0 text-[var(--color-text)]"
                />
              </div>
              <div className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)] border-[var(--color-border)]">
                <label className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mb-2 flex items-center gap-1"><CreditCard size={12}/> {t("expected_cost")}</label>
                <div className="flex items-center gap-1">
                  <span className="text-xl font-black text-[var(--color-text-muted)]">{symbol}</span>
                  <input
                    type="number"
                    value={localCost}
                    onChange={(e) => setLocalCost(parseFloat(e.target.value) || 0)}
                    className="w-full bg-transparent text-xl font-black tabular-nums border-none p-0 outline-none focus:ring-0 text-[var(--color-text)]"
                  />
                </div>
                <label htmlFor={actualCostInputId} className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mt-3 mb-1 block">{t("actual_cost")}</label>
                <div className="flex items-center gap-1">
                  <span className="text-sm font-black text-[var(--color-text-muted)]">{symbol}</span>
                  <input
                    id={actualCostInputId}
                    type="number"
                    min={0}
                    value={localActual}
                    onChange={(e) => {
                      setLocalActual(e.target.value);
                      setActualTouched(true);
                    }}
                    placeholder="—"
                    className="w-full bg-transparent text-sm font-black tabular-nums border-none p-0 outline-none focus:ring-0 text-[var(--color-text)]"
                  />
                </div>
              </div>
            </div>

            {/* Who it is for */}
            {members.length > 1 && (
              <div className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)]">
                <p className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mb-1 flex items-center gap-1">
                  <Users size={12} aria-hidden="true" /> {t("participants_label")}
                </p>
                <p className="text-xs text-[var(--color-text-secondary)] mb-3">
                  {localParticipants.length === 0 ? t("participants_hint_shared") : t("participants_hint_assigned")}
                </p>
                <ParticipantPicker
                  members={members}
                  value={localParticipants}
                  onChange={setLocalParticipants}
                  currentUserId={currentUserId}
                  disabled={!canAssign}
                />
              </div>
            )}

            {/* What it cost: the linked expenses */}
            {onAddExpense && (
              <section aria-label={t("activity_expenses_region")} className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)]">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <p className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] flex items-center gap-1">
                    <ReceiptText size={12} aria-hidden="true" /> {t("expenses_title")}
                  </p>
                  <button
                    type="button"
                    onClick={onAddExpense}
                    className="min-h-11 inline-flex items-center gap-1 rounded-xl px-3 text-xs font-bold text-[var(--color-primary)] hover:bg-[var(--color-primary-subtle)] transition-colors"
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t("expenses_add")}
                  </button>
                </div>
                {expenses.length === 0 ? (
                  <p className="text-xs text-[var(--color-text-secondary)]">{t("activity_expenses_empty")}</p>
                ) : (
                  <ul className="space-y-1">
                    {expenses.map((expense) => {
                      return (
                        <li key={expense.id}>
                          <button
                            type="button"
                            onClick={() => onOpenExpense?.(expense)}
                            className="min-h-11 w-full flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-left hover:bg-[var(--color-surface)] transition-colors"
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-bold text-[var(--color-text)]">{expense.title}</span>
                              <span className="block truncate text-[11px] text-[var(--color-text-secondary)]">
                                {payersLabel(expense.payers.map((payer) => payer.userId), personNamer(members, t("expenses_former_member")), t)}
                              </span>
                            </span>
                            <span className="shrink-0 text-sm font-black tabular-nums text-[var(--color-text)]">{formatCents(expense.amountCents, expense.currency, lang)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {/* Notes */}
            <div className="bg-[var(--color-surface-subtle)] rounded-3xl p-5 border border-[var(--color-border)] border-[var(--color-border)] relative">
              <label className="text-[10px] font-black uppercase tracking-widest text-[var(--color-text-muted)] mb-3 flex items-center gap-1"><FileText size={12}/> {t("notes")}</label>

              <textarea
                value={localNotes}
                onChange={(e) => setLocalNotes(e.target.value)}
                placeholder={t("notes_placeholder")}
                className="w-full bg-transparent text-sm font-medium border-none p-0 outline-none focus:ring-0 min-h-[120px] resize-none text-[var(--color-text)] leading-relaxed"
              />
            </div>

            {/* Attachments Section */}
            <ActivityFilesSection 
              activityId={activity.id} 
              files={activity.files} 
              onPreview={onPreviewFile}
            />
          </div>
        </div>

        {/* BOTTOM ACTION BAR */}
        <div className="p-4 md:px-10 border-t border-[var(--color-border)] border-[var(--color-border)]/50 bg-[var(--color-surface-subtle)] dark:bg-[var(--color-bg)] flex gap-3 pb-safe">
           <button 
             onClick={() => { onDelete(); onClose(); }}
             className="size-14 shrink-0 rounded-[1.5rem] bg-[var(--color-danger)]/10 text-[var(--color-danger)] flex items-center justify-center hover:bg-[var(--color-danger)]/20 transition-colors"
           >
             <Trash2 size={20} />
           </button>
           <button 
             onClick={() => { onDuplicate(); onClose(); }}
             className="size-14 shrink-0 rounded-[1.5rem] bg-[var(--color-primary-subtle)] dark:bg-[var(--color-primary)]/20 text-[var(--color-primary)] items-center justify-center hover:bg-[var(--color-primary-subtle)] transition-colors hidden md:flex"
           >
             <Plus size={24} />
           </button>
           <button 
             onClick={() => {
                onSave({
                  title: localTitle,
                  time: localTime,
                  durationMin: localDuration,
                  category: localCategory,
                  expectedCost: localCost,
                  ...(actualTouched ? { actualCost: parseActualCost(localActual) } : {}),
                  location: localLocation,
                  notes: localNotes
                });
                if (canAssign && participantsChanged) onSaveParticipants?.(localParticipants);
                onClose();
             }}
             className="flex-1 rounded-[1.5rem] bg-[var(--color-text)] dark:bg-white text-white dark:text-[var(--color-text)] font-black text-sm uppercase tracking-widest shadow-xl flex items-center justify-center hover:scale-[1.02] active:scale-[0.98] transition-transform"
           >
             {t("save_changes")}
           </button>
        </div>
      </motion.div>
    </div>
  );
}
