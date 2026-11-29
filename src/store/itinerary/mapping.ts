/**
 * Pure helpers of the itinerary store: database row shapes, row <-> app mappers and the
 * plan/summary builders. Nothing here reads or writes store state.
 */
import { MEMORY_NOTE_MAX, type MemoryPatch } from "@/lib/memories-sync";
import { getCurrentDateString, resolveTripSelection } from "@/lib/trip-selection";
import { createOfflineId } from "@/lib/offline-state";
import { parseTravelContext } from "@/lib/travel-context";
import type {
  Activity,
  ActivityFile,
  ActivityOrigin,
  ActivityState,
  BookingDetails,
  CriticalReservation,
  FocusArea,
  TripDay,
  TripPlan,
  TripSummary,
} from "@/lib/types";

export type ActivityFileDb = {
  id: string;
  activity_id: string;
  trip_id: string;
  user_id: string;
  file_url: string;
  file_path: string;
  file_type: "pdf" | "image" | "other";
  file_name: string;
  created_at: string;
  focus_area?: FocusArea | null;
};

export type ActivityDb = {
  id: string;
  day_id: string;
  trip_id: string;
  user_id: string;
  city?: string | null;
  title: string;
  time: string;
  duration_min: number;
  notes?: string | null;
  location?: string | null;
  maps_url?: string | null;
  reservation_url?: string | null;
  expected_cost?: number | null;
  actual_cost?: number | null;
  category: Activity["category"];
  priority: Activity["priority"];
  state: ActivityState;
  sort_order: number;
  time_confidence?: number | null;
  time_inferred?: boolean | null;
  origin?: ActivityOrigin | null;
  booking?: BookingDetails | null;
};

export type TripDb = {
  id: string;
  name: string;
  user_id: string | null;
  start_date?: string | null;
  end_date?: string | null;
  created_at?: string | null;
  is_favorite?: boolean | null;
  travel_context?: unknown;
  /** Absent until trip_covers_migration.sql runs; select("*") never fails over it. */
  cover_path?: string | null;
};

export type TripDayDb = {
  id: string;
  trip_id: string;
  user_id: string;
  date: string;
  city: string;
  label: string;
};

export type ReservationDb = {
  id: string;
  trip_id: string;
  user_id: string;
  title: string;
  booking_deadline: string;
  reservation_date: string;
  booking_link?: string | null;
  urgency: CriticalReservation["urgency"];
  status: CriticalReservation["status"];
  price?: number | null;
};

export const mapActivityFileFromDb = (db: ActivityFileDb): ActivityFile => ({
  id: db.id,
  activityId: db.activity_id,
  tripId: db.trip_id,
  userId: db.user_id,
  fileUrl: db.file_url,
  filePath: db.file_path,
  fileType: db.file_type,
  fileName: db.file_name,
  createdAt: db.created_at,
  focusArea: db.focus_area ?? undefined,
});

export const mapActivityFromDb = (db: ActivityDb): Activity => ({
  id: db.id,
  dayId: db.day_id,
  tripId: db.trip_id,
  userId: db.user_id,
  city: db.city ?? "",
  title: db.title,
  time: db.time,
  durationMin: db.duration_min,
  notes: db.notes ?? undefined,
  location: db.location ?? undefined,
  mapsUrl: db.maps_url ?? undefined,
  reservationUrl: db.reservation_url ?? undefined,
  expectedCost: db.expected_cost ?? undefined,
  // Undefined when the column is absent or empty; select("*") never fails over it.
  actualCost: db.actual_cost ?? undefined,
  category: db.category,
  priority: db.priority,
  state: db.state,
  sort_order: db.sort_order,
  timeConfidence: db.time_confidence ?? undefined,
  timeInferred: db.time_inferred ?? false,
  // Undefined (not "manual") when the column is absent, so rows read before the migration
  // never write an origin column back.
  origin: db.origin ?? undefined,
  booking: db.booking ?? undefined,
});

export const mapActivityToDb = (activity: Partial<Activity>) => ({
  day_id: activity.dayId,
  trip_id: activity.tripId,
  user_id: activity.userId,
  title: activity.title,
  time: activity.time,
  duration_min: activity.durationMin,
  notes: activity.notes,
  location: activity.location,
  maps_url: activity.mapsUrl,
  reservation_url: activity.reservationUrl,
  expected_cost: activity.expectedCost,
  category: activity.category,
  priority: activity.priority,
  state: activity.state,
  sort_order: activity.sort_order,
  time_confidence: activity.timeConfidence,
  time_inferred: activity.timeInferred,
  // Only when set: postgrest-js turns every key of an array insert into a column, so an
  // undefined origin would be sent as NULL (or as an unknown column before the migration).
  ...(activity.origin !== undefined ? { origin: activity.origin } : {}),
  ...(activity.booking !== undefined ? { booking: activity.booking } : {}),
  // Only when the user set it (null clears it), for the same reason as origin.
  ...(activity.actualCost !== undefined ? { actual_cost: activity.actualCost } : {}),
});

/**
 * Array inserts list the union of all row keys as columns (postgrest-js), so rows must share
 * the same keys: when any row carries an origin, the others get "manual" instead of NULL.
 */
export function withUniformOrigin<T extends { origin?: ActivityOrigin }>(rows: T[]): T[] {
  if (!rows.some((row) => row.origin !== undefined)) return rows;
  return rows.map((row) => (row.origin === undefined ? { ...row, origin: "manual" as const } : row));
}

export function buildTripSummaryFromPlan(plan: TripPlan): TripSummary {
  return {
    id: plan.id,
    name: plan.name,
    startDate: plan.startDate,
    endDate: plan.endDate,
    createdAt: plan.createdAt,
    isFavorite: plan.isFavorite,
    coverPath: plan.coverPath ?? null,
    dayCount: plan.days.length,
    activityCount: plan.days.reduce((total, day) => total + day.activities.length, 0),
  };
}

export function normalizeTripPlan(plan: TripPlan): TripPlan {
  return {
    ...plan,
    shoppingItems: plan.shoppingItems ?? [],
    ignoredShoppingSuggestionKeys: plan.ignoredShoppingSuggestionKeys ?? [],
  };
}

export function buildTripPlan(
  trip: TripDb,
  days: TripDayDb[],
  activities: ActivityDb[],
  reservations: ReservationDb[],
  files: ActivityFileDb[]
): TripPlan {
  const mappedFiles = files.map(mapActivityFileFromDb);

  return {
    id: trip.id,
    name: trip.name,
    userId: trip.user_id,
    startDate: trip.start_date ?? undefined,
    endDate: trip.end_date ?? undefined,
    createdAt: trip.created_at ?? undefined,
    isFavorite: trip.is_favorite ?? false,
    travelContext: parseTravelContext(trip.travel_context) ?? undefined,
    coverPath: trip.cover_path ?? null,
    days: days.map((day) => ({
      id: day.id,
      date: day.date,
      city: day.city,
      label: day.label,
      userId: day.user_id,
      activities: activities
        .filter((activity) => activity.day_id === day.id)
        .map((activity) => ({
          ...mapActivityFromDb(activity),
          files: mappedFiles.filter((file) => file.activityId === activity.id),
        })),
    })),
    criticalReservations: reservations.map((reservation) => ({
      id: reservation.id,
      title: reservation.title,
      userId: reservation.user_id,
      bookingDeadline: reservation.booking_deadline,
      reservationDate: reservation.reservation_date,
      bookingLink: reservation.booking_link ?? undefined,
      urgency: reservation.urgency,
      status: reservation.status,
      price: reservation.price ?? undefined,
    })),
    shoppingItems: [],
    ignoredShoppingSuggestionKeys: [],
  };
}

export function sortActivities(activities: Activity[]) {
  return [...activities].sort((left, right) => {
    if (left.sort_order !== right.sort_order) return left.sort_order - right.sort_order;
    return left.time.localeCompare(right.time);
  });
}

export function buildTripSummaryFromDb(
  trip: TripDb & {
    trip_days?: { count: number }[];
    activities?: { count: number }[];
  }
): TripSummary {
  return {
    id: String(trip.id),
    name: String(trip.name),
    ...(trip.user_id ? { userId: String(trip.user_id) } : {}),
    startDate: trip.start_date ?? undefined,
    endDate: trip.end_date ?? undefined,
    createdAt: trip.created_at ?? undefined,
    isFavorite: trip.is_favorite ?? false,
    coverPath: trip.cover_path ?? null,
    dayCount: Number(trip.trip_days?.[0]?.count ?? 0),
    activityCount: Number(trip.activities?.[0]?.count ?? 0),
  };
}

export function sortTripSummariesForUi(trips: TripSummary[]) {
  const selection = resolveTripSelection({
    current_date: getCurrentDateString(),
    trips: trips
      .filter((trip) => Boolean(trip.startDate && trip.endDate))
      .map((trip) => ({
        id: trip.id,
        name: trip.name,
        start_date: trip.startDate as string,
        end_date: trip.endDate as string,
        is_favorite: Boolean(trip.isFavorite),
        created_at: trip.createdAt ?? "",
      })),
  });

  const orderedIds = [
    ...selection.groups.active.map((trip) => trip.id),
    ...selection.groups.upcoming.map((trip) => trip.id),
    ...selection.groups.past.map((trip) => trip.id),
  ];
  const orderedIdSet = new Set(orderedIds);
  const orderedTrips = orderedIds
    .map((tripId) => trips.find((trip) => trip.id === tripId))
    .filter((trip): trip is TripSummary => Boolean(trip));
  const unsortedTrips = trips.filter((trip) => !orderedIdSet.has(trip.id));

  return [...orderedTrips, ...unsortedTrips];
}

export function buildFavoriteValue(tripId: string, nextFavorite: boolean, candidateTripId: string) {
  return nextFavorite ? candidateTripId === tripId : false;
}

export function applyFavoriteSummaryState(trips: TripSummary[], tripId: string, nextFavorite: boolean) {
  return sortTripSummariesForUi(
    trips.map((trip) => ({
      ...trip,
      isFavorite: buildFavoriteValue(tripId, nextFavorite, trip.id),
    }))
  );
}

export function applyFavoritePlanState(plan: TripPlan | null, tripId: string, nextFavorite: boolean) {
  if (!plan) return null;

  return {
    ...plan,
    isFavorite: buildFavoriteValue(tripId, nextFavorite, plan.id),
  };
}

/** The chosen people besides the author, once each. */
export function otherMembers(userIds: string[], authorId: string): string[] {
  return [...new Set(userIds)].filter((userId) => userId !== authorId);
}

export type MemoryColumns = { activity_id?: string | null; note?: string | null; rating?: number | null };

/**
 * The memories columns a create or patch sets, or null when a value is invalid: the activity
 * must be one of this trip's, the rating a whole 1-5 and the note within its limit.
 */
export function memoryFields(trip: TripPlan, patch: MemoryPatch): MemoryColumns | null {
  const fields: MemoryColumns = {};
  if (patch.activityId !== undefined) {
    if (patch.activityId !== null && !trip.days.some((day) => day.activities.some((activity) => activity.id === patch.activityId))) return null;
    fields.activity_id = patch.activityId;
  }
  if (patch.note !== undefined) {
    const note = patch.note?.trim() ?? "";
    if (note.length > MEMORY_NOTE_MAX) return null;
    fields.note = note || null;
  }
  if (patch.rating !== undefined) {
    if (patch.rating !== null && !(Number.isInteger(patch.rating) && patch.rating >= 1 && patch.rating <= 5)) return null;
    fields.rating = patch.rating;
  }
  return fields;
}

export function buildSeedDays(tripId: string, userId: string, startDate: string, endDate: string) {
  const days: TripDay[] = [];
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T00:00:00`);
  let dayCounter = 1;
  const cursor = new Date(start);

  while (cursor <= end && dayCounter <= 90) {
    days.push({
      id: createOfflineId("day"),
      date: cursor.toISOString().split("T")[0],
      city: "New Destination",
      label: `Day ${dayCounter}`,
      userId,
      activities: [],
    });
    cursor.setDate(cursor.getDate() + 1);
    dayCounter += 1;
  }

  return days.map((day) => ({
    ...day,
    activities: [],
  }));
}
