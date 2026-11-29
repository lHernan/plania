import { NextResponse } from "next/server";
import type { User } from "@supabase/supabase-js";
import { getAuthClient } from "@/lib/supabase-server";

/**
 * For routes that spend a paid API key but also serve guests: every visitor has a session
 * (anonymous ones included), so a request without one is not coming from the app.
 */
export async function requireSession(request: Request): Promise<{ user: User; response?: never } | { user?: never; response: NextResponse }> {
  const { data, error } = await getAuthClient(request).auth.getUser();
  if (error || !data?.user) return { response: NextResponse.json({ error: "unauthorized" }, { status: 401 }) };
  return { user: data.user };
}
