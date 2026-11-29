import type { User } from "@supabase/supabase-js";
import type { getServiceRoleSupabase } from "@/lib/supabase-server";

type AdminClient = ReturnType<typeof getServiceRoleSupabase>;
type LookupError = { message: string; status?: number };

/** Auth lists users in pages (50 by default), so a single listUsers() misses everyone after them. */
const PAGE_SIZE = 1000;

/** The registered user with this email (case-insensitive), walking every page of the user list. */
export async function findUserByEmail(admin: AdminClient, email: string): Promise<{ user: User | null; error: LookupError | null }> {
  const wanted = email.toLowerCase();
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: PAGE_SIZE });
    if (error) return { user: null, error };
    const user = data.users.find((u) => u.email?.toLowerCase() === wanted);
    if (user) return { user, error: null };
    // The server's own next page, not a short page: it may cap the page size below PAGE_SIZE.
    if (!data.nextPage || data.nextPage <= page) return { user: null, error: null };
  }
}

/** Email of each user id; ids of deleted users are left out, any other lookup error is reported. */
export async function emailsByIds(admin: AdminClient, ids: string[]): Promise<{ emails: Map<string, string>; error: LookupError | null }> {
  const results = await Promise.all([...new Set(ids)].map(async (id) => ({ id, ...(await admin.auth.admin.getUserById(id)) })));
  const emails = new Map<string, string>();
  for (const { id, data, error } of results) {
    if (error) {
      if (error.status === 404) continue;
      return { emails, error };
    }
    if (data.user) emails.set(id, data.user.email ?? "");
  }
  return { emails, error: null };
}
