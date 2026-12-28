import { expect, it } from "vitest";
import type { TrpcContext } from "./_core/context";
import { getUserByOpenId } from "./db";
import { appRouter } from "./routers";
import { createTestUser, deleteFixtures } from "./test-helpers/fixtures";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";

function caller(user: TrpcContext["user"]) {
  return appRouter.createCaller({
    user, authSession: null, authSessionExpiresAt: null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  });
}

it("auth.me returns no account to anonymous callers", async () => {
  await expect(caller(null).auth.me()).resolves.toBeNull();
});

it("auth.me omits internal password fields even when they are null", async () => {
  await ensureVerifiedTestDb();
  const fixture = await createTestUser();
  try {
    const row = await getUserByOpenId(fixture.openId);
    if (!row) throw new Error("Missing synthetic user");
    const result = await caller(row).auth.me();
    expect(result?.id).toBe(fixture.id);
    expect(result?.role).toBe("user");
    const keys = Object.keys(result ?? {});
    expect(keys).not.toContain("password");
    expect(keys).not.toContain("passwordHash");
  } finally {
    await deleteFixtures({ userIds: [fixture.id] });
  }
});

it("auth.me projects only reviewed fields without changing the authenticated context", async () => {
  await ensureVerifiedTestDb();
  const fixture = await createTestUser({ role: "author" });
  try {
    const row = await getUserByOpenId(fixture.openId);
    if (!row) throw Error("Missing synthetic author");
    const user = Object.freeze({ ...row, passwordHash: "synthetic-marker", futureInternal: true });
    const { id, name, email, role, authorName, loginMethod, createdAt, updatedAt, lastSignedIn } = row;
    const result = await caller(user).auth.me();
    expect(result).toStrictEqual({ id, name, email, role, authorName, loginMethod, createdAt, updatedAt, lastSignedIn });
    expect(result).not.toHaveProperty("openId");
    expect(result).not.toHaveProperty("passwordHash");
    expect(result).not.toHaveProperty("futureInternal");
    expect(user.passwordHash).toBe("synthetic-marker");
  } finally {
    await deleteFixtures({ userIds: [fixture.id] });
  }
});
