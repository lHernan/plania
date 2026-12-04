import type { ShoppingAssistantResponse } from "@/lib/types";

export async function callShoppingAssistant(payload: Record<string, unknown>) {
  const response = await fetch("/api/shopping-assistant", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ error: "Shopping assistant failed" }));
    throw new Error(errorBody.error || "Shopping assistant failed");
  }

  return (await response.json()) as ShoppingAssistantResponse;
}

const CITY_COUNTRY_MAP: Record<string, string> = {
  tokyo: "Japan",
  osaka: "Japan",
  kyoto: "Japan",
  nara: "Japan",
  sapporo: "Japan",
  fukuoka: "Japan",
  seoul: "South Korea",
  busan: "South Korea",
  incheon: "South Korea",
};

export function shallowEqualShoppingUi(left: ShoppingAssistantResponse["ui"], right: ShoppingAssistantResponse["ui"]) {
  return (
    left.input_mode === right.input_mode &&
    left.input_placeholder === right.input_placeholder &&
    left.list_style === right.list_style &&
    left.show_suggestions_card === right.show_suggestions_card
  );
}

export function resolveShoppingDayCountry(city: string, tripName?: string) {
  const normalizedCity = city.trim().toLowerCase();
  if (CITY_COUNTRY_MAP[normalizedCity]) return CITY_COUNTRY_MAP[normalizedCity];
  if (tripName?.includes("Japan")) return "Japan";
  if (tripName?.includes("Korea")) return "South Korea";
  return city;
}
