import { describe, expect, it, vi } from "vitest";
import { emailsByIds, findUserByEmail } from "@/lib/share/users";

// Auth lists users 50 per page by default; a project with more users must still be found.
const users = Array.from({ length: 2500 }, (_, i) => ({ id: `u${i}`, email: `User${i}@test.com` }));

// Like Auth: nextPage comes from the Link header and is null on the last page.
function listPage(page: number, size: number) {
  return {
    data: { users: users.slice((page - 1) * size, page * size), nextPage: page * size < users.length ? page + 1 : null },
    error: null,
  };
}

function admin() {
  return {
    auth: {
      admin: {
        listUsers: vi.fn(async ({ page = 1, perPage = 50 }: { page?: number; perPage?: number } = {}) => listPage(page, perPage)),
        getUserById: vi.fn(async (id: string) => {
          const user = users.find((u) => u.id === id);
          return user
            ? { data: { user }, error: null }
            : { data: { user: null }, error: { status: 404, message: "User not found" } };
        }),
      },
    },
  } as never;
}

describe("findUserByEmail", () => {
  it("finds a user past the first page, ignoring case", async () => {
    const client = admin();
    expect(await findUserByEmail(client, "user2100@TEST.com")).toEqual({ user: users[2100], error: null });
  });

  it("keeps reading when the server returns smaller pages than asked", async () => {
    const client = admin() as { auth: { admin: { listUsers: ReturnType<typeof vi.fn> } } };
    client.auth.admin.listUsers.mockImplementation(async ({ page = 1 }: { page?: number } = {}) => listPage(page, 500));
    expect((await findUserByEmail(client as never, "user1200@test.com")).user).toEqual(users[1200]);
  });

  it("returns no user after the last page", async () => {
    const client = admin();
    expect(await findUserByEmail(client, "nobody@test.com")).toEqual({ user: null, error: null });
  });

  it("reports a listing error", async () => {
    const client = admin() as { auth: { admin: { listUsers: ReturnType<typeof vi.fn> } } };
    client.auth.admin.listUsers.mockResolvedValueOnce({ data: { users: [] }, error: { message: "down" } });
    expect((await findUserByEmail(client as never, "user1@test.com")).error).toEqual({ message: "down" });
  });
});

describe("emailsByIds", () => {
  it("returns the email of every id, also users past the first page, and skips deleted ones", async () => {
    const client = admin();
    const { emails, error } = await emailsByIds(client, ["u3", "u2400", "gone"]);
    expect(error).toBeNull();
    expect(emails).toEqual(new Map([["u3", "User3@test.com"], ["u2400", "User2400@test.com"]]));
  });

  it("reports an error other than a missing user", async () => {
    const client = admin() as { auth: { admin: { getUserById: ReturnType<typeof vi.fn> } } };
    client.auth.admin.getUserById.mockResolvedValueOnce({ data: { user: null }, error: { status: 500, message: "down" } });
    expect((await emailsByIds(client as never, ["u1"])).error).toEqual({ status: 500, message: "down" });
  });
});
