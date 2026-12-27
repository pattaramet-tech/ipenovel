import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { sdk } from "./_core/sdk";
import { __setDbForTests } from "./db";
import { getTestDb } from "./test-helpers/testDb";
import * as registry from "./services/sessionRegistry";
import {
  authSessions,
  readingLeases,
  sessionSlots,
  users,
} from "../drizzle/schema";

/**
 * IPE-SESSION-01 — role-aware session slots.
 *
 * A global admin (users.role = 'admin') is EXEMPT from the 2-slot ceiling; a
 * user or an author keeps it. The ceiling is role-resolved from the CURRENT
 * DB role inside the slots-locked tx at every quota decision (allocate,
 * adopt, pending claim, legacy promotion, chooser, reconcile), so:
 *
 *  - every admin login is active however many land at once, and reconcile
 *    never demotes an admin;
 *  - once the DB role stops saying admin, reconcile demotes the account back
 *    to the member quota — it never revokes and never promotes;
 *  - a pending_choice / unslotted_legacy row promotes once the role says
 *    admin (registry call and real SDK auth path alike);
 *  - a terminal row (revoked / expired) is never resurrected by any promoter;
 *  - an expired row holds no slot and is omitted from reconcile and the
 *    current-login list;
 *  - none of this lets one account displace another account's session.
 *
 * Real registry + real SDK auth path against the test database, no mocks.
 * READER_SESSION_CONTROLS is flipped OFF only inside the OFF→ON test, and
 * restored in its finally.
 */

function insertId(result: any): number {
  const id = Number(result?.[0]?.insertId ?? result?.insertId);
  if (!Number.isInteger(id) || id <= 0)
    throw new Error("Insert did not return a valid id");
  return id;
}

const MEMBER_SLOTS = 2;

const SESSION_30D_MS = 30 * 86400000;
const MINUTE_MS = 60000;

const futureExpiry = () => new Date(Date.now() + SESSION_30D_MS);

function setFlag(on: boolean) {
  process.env.READER_SESSION_CONTROLS = on ? "true" : "false";
}

describe("IPE-SESSION-01 admin session slots", () => {
  const db = getTestDb();
  const tag = randomUUID().replace(/-/g, "").slice(0, 10);
  const createdUserIds: number[] = [];
  const createdSessionIds: number[] = [];

  type Role = "user" | "author" | "admin";
  interface Account {
    id: number;
    openId: string;
  }
  interface Minted {
    token: string;
    row: registry.AuthSessionRow;
  }
  interface SessionView {
    id: number;
    status: registry.AuthSessionStatus;
    revokedReason: string | null;
    /** DB-time liveness (expiresAt > NOW()): 1 live, 0 elapsed. */
    live: number;
  }

  const sessionProjection = {
    id: authSessions.id,
    status: authSessions.status,
    revokedReason: authSessions.revokedReason,
    live: sql<number>`(${authSessions.expiresAt} > NOW())`,
  };

  /** Fresh account per test — quota state must never leak between tests. */
  async function freshUser(role: Role): Promise<Account> {
    const openId = `ipe-slots-${tag}-${randomUUID().slice(0, 8)}`;
    const id = insertId(
      await db.insert(users).values({
        openId,
        name: `IPE-SESSION-01 ${tag}`,
        email: `ipe-session-01-${randomUUID().slice(0, 8)}@example.test`,
        loginMethod: "test",
        role,
      })
    );
    createdUserIds.push(id);
    return { id, openId };
  }

  /** Mints a v2 cookie + registry row (the allocator decides status per role/slots). */
  async function mintV2(
    user: Account,
    label: string,
    opts: { rotateRowId?: number } = {}
  ): Promise<Minted> {
    const sid = registry.generateSid();
    const token = await sdk.createSessionToken(user.openId, {
      sid,
      expiresInMs: SESSION_30D_MS,
    });
    const row = await registry.allocateSessionRow({
      userId: user.id,
      token,
      sid,
      expiresAt: futureExpiry(),
      createdVia: "google",
      clientLabel: label,
      rotateRowId: opts.rotateRowId,
    });
    createdSessionIds.push(row.id);
    return { token, row };
  }

  /** A legacy v1 cookie (no sid) adopted into the registry. */
  async function mintLegacy(user: Account): Promise<Minted> {
    const token = await sdk.createSessionToken(user.openId, {
      expiresInMs: SESSION_30D_MS,
    });
    const row = await registry.adoptLegacySession({
      userId: user.id,
      token,
      expiresAt: futureExpiry(),
      clientLabel: "legacy device",
    });
    if (!row) throw new Error("legacy adoption returned no registry row");
    createdSessionIds.push(row.id);
    return { token, row };
  }

  /** N logins in one burst — they serialize on the account's slots lock. */
  const mintBurst = (user: Account, label: string, n: number) =>
    Promise.all(
      Array.from({ length: n }, (_, i) => mintV2(user, `${label} ${i + 1}`))
    );

  const authByCookie = (token: string) =>
    sdk.authenticateRequestWithSession({
      headers: { cookie: `app_session_id=${token}` },
    } as any);

  async function sessionsOf(userId: number): Promise<SessionView[]> {
    return db
      .select(sessionProjection)
      .from(authSessions)
      .where(eq(authSessions.userId, userId));
  }

  async function viewOf(id: number): Promise<SessionView> {
    const [row] = await db
      .select(sessionProjection)
      .from(authSessions)
      .where(eq(authSessions.id, id));
    if (!row) throw new Error(`session row ${id} not found`);
    return row;
  }

  /** The registry's own quota predicate: status active AND not past its DB deadline. */
  const liveActiveIds = (rows: SessionView[]) =>
    rows
      .filter(r => r.status === "active" && Number(r.live) === 1)
      .map(r => r.id)
      .sort((a, b) => a - b);

  const idsOf = (minted: Minted[]) =>
    minted.map(m => m.row.id).sort((a, b) => a - b);

  async function counterOf(userId: number): Promise<number | null> {
    const [row] = await db
      .select({ activeCount: sessionSlots.activeCount })
      .from(sessionSlots)
      .where(eq(sessionSlots.userId, userId));
    return row?.activeCount ?? null;
  }

  /** The role change happens in the DB only — same account, same cookies, no new login. */
  async function setRole(user: Account, role: Role) {
    await db.update(users).set({ role }).where(eq(users.id, user.id));
  }

  /** Moves a row's DB deadline into the past WITHOUT touching its status (the expirer has not run). */
  async function elapseDeadline(id: number) {
    await db
      .update(authSessions)
      .set({ expiresAt: new Date(Date.now() - MINUTE_MS) })
      .where(eq(authSessions.id, id));
  }

  /** Pins a visibility instant, so "most recently seen" is decided, not tied on loginAt's second. */
  async function seenAt(id: number, lastSeenAt: Date) {
    await db.update(authSessions).set({ lastSeenAt }).where(eq(authSessions.id, id));
  }

  beforeAll(async () => {
    __setDbForTests(db);
    setFlag(true);
  });

  afterAll(async () => {
    setFlag(false);
    __setDbForTests(null);
    if (!createdUserIds.length) return;
    if (createdSessionIds.length) {
      await db
        .delete(authSessions)
        .where(inArray(authSessions.id, createdSessionIds));
    }
    await db
      .delete(authSessions)
      .where(inArray(authSessions.userId, createdUserIds));
    await db
      .delete(readingLeases)
      .where(inArray(readingLeases.userId, createdUserIds));
    await db
      .delete(sessionSlots)
      .where(inArray(sessionSlots.userId, createdUserIds));
    await db.delete(users).where(inArray(users.id, createdUserIds));
  });

  beforeEach(() => {
    setFlag(true);
  });

  // =====================================================================
  // Simultaneous admin allocate — five at once, then more; reconcile still active
  // =====================================================================
  it("keeps every concurrent admin login and a subsequent legacy adoption active after reconciliation", async () => {
    const admin = await freshUser("admin");
    const burst = await mintBurst(admin, "admin", 8);
    expect(burst.every(s => s.row.status === "active")).toBe(true);
    expect(await counterOf(admin.id)).toBe(8);
    const legacy = await mintLegacy(admin);
    expect(legacy.row.status).toBe("active");
    expect(await counterOf(admin.id)).toBe(9);
    await registry.reconcileAfterFlagOn(admin.id);
    expect((await authByCookie(burst[7].token)).sessionRow?.status).toBe(
      "active"
    );
    expect(liveActiveIds(await sessionsOf(admin.id))).toEqual(
      idsOf([...burst, legacy])
    );
    expect(await counterOf(admin.id)).toBe(9);
  });

  // =====================================================================
  // OFF→ON: sessions minted while the controls were OFF survive reconciliation
  // =====================================================================
  it("keeps all valid admin profiles after controls are re-enabled", async () => {
    const admin = await freshUser("admin");
    let profiles: Minted[] = [];
    setFlag(false);
    try {
      profiles = await mintBurst(admin, "off", 5);
    } finally {
      setFlag(true);
    }
    expect(profiles.every(s => s.row.status === "active")).toBe(true);
    await registry.reconcileAfterFlagOn(admin.id);
    expect(liveActiveIds(await sessionsOf(admin.id))).toEqual(idsOf(profiles));
  });

  // =====================================================================
  // User and author: the third login is pending
  // =====================================================================
  it.each(["user", "author"] as const)(
    "role=%s — the third login is pending_choice; the admin quota never reaches a non-admin",
    async role => {
      const member = await freshUser(role);
      const a = await mintV2(member, `${role} device A`);
      const b = await mintV2(member, `${role} device B`);
      const c = await mintV2(member, `${role} device C`);
      expect([a.row.status, b.row.status, c.row.status]).toEqual([
        "active",
        "active",
        "pending_choice",
      ]);
      expect(await counterOf(member.id)).toBe(MEMBER_SLOTS);

      // A legacy cookie adopted while the member quota is full stays unslotted;
      // reconcile changes neither the pending nor the unslotted row.
      const legacy = await mintLegacy(member);
      expect(legacy.row.status).toBe("unslotted_legacy");
      await registry.reconcileAfterFlagOn(member.id);
      expect(liveActiveIds(await sessionsOf(member.id))).toHaveLength(
        MEMBER_SLOTS
      );
      expect((await viewOf(c.row.id)).status).toBe("pending_choice");
      expect((await viewOf(legacy.row.id)).status).toBe("unslotted_legacy");
      expect(await counterOf(member.id)).toBe(MEMBER_SLOTS);
    }
  );

  // =====================================================================
  // DB promotion of pending and legacy rows once the role says admin
  // =====================================================================
  it("the quota follows the CURRENT DB role — once the role says admin, the account's pending and legacy rows promote on the next decision", async () => {
    const member = await freshUser("user");
    const a = await mintV2(member, "A device");
    const b = await mintV2(member, "B device");
    const pending = await mintV2(member, "C device"); // third login → pending under the member quota
    const legacy = await mintLegacy(member); // full → unslotted
    expect(pending.row.status).toBe("pending_choice");
    expect(legacy.row.status).toBe("unslotted_legacy");
    // Control: the member quota refuses both promotions.
    const claim = await registry.maybeActivatePending({
      sessionId: pending.row.id,
      activateExpiresAt: futureExpiry(),
    });
    expect(claim!.status).toBe("pending_choice");
    expect((await registry.maybePromoteUnslotted(legacy.row.id))!.status).toBe(
      "unslotted_legacy"
    );

    await setRole(member, "admin");

    const promoted = await registry.maybeActivatePending({
      sessionId: pending.row.id,
      activateExpiresAt: futureExpiry(),
    });
    expect(promoted!.status).toBe("active");
    // The legacy cookie promotes through the real SDK auth path.
    const auth = await authByCookie(legacy.token);
    expect(auth.user.role).toBe("admin");
    expect(auth.sessionRow!.status).toBe("active");
    expect(liveActiveIds(await sessionsOf(member.id))).toEqual(
      idsOf([a, b, pending, legacy])
    );
    expect(await counterOf(member.id)).toBe(4);
  });

  it("leaves both pending profiles intact when the target is not active", async () => {
    const member = await freshUser("user");
    await mintBurst(member, "active", 2);
    const [first, second] = await mintBurst(member, "pending", 2);
    for (const target of [first, second]) {
      const result = await registry.resolveThirdLogin({
        callerSessionId: first.row.id,
        displaceSessionId: target.row.id,
        activateExpiresAt: futureExpiry(),
      });
      expect(result.ok).toBe(false);
      expect((await viewOf(target.row.id)).status).toBe("pending_choice");
    }
    expect(await counterOf(member.id)).toBe(2);
  });

  it("a stale chooser after promotion never displaces another valid profile", async () => {
    const account = await freshUser("author");
    const [a] = await mintBurst(account, "member", 2);
    const pending = await mintV2(account, "pending");
    await setRole(account, "admin");
    await registry.resolveThirdLogin({
      callerSessionId: pending.row.id,
      displaceSessionId: a.row.id,
      activateExpiresAt: futureExpiry(),
    });
    expect((await authByCookie(pending.token)).sessionRow?.status).toBe(
      "active"
    );
    expect((await viewOf(a.row.id)).status).toBe("active");
    expect(await counterOf(account.id)).toBe(3);
  });

  // =====================================================================
  // Expiry / revoke can never resurrect a row
  // =====================================================================
  it("does not revive revoked pending or elapsed legacy rows on promotion", async () => {
    const account = await freshUser("user");
    await mintBurst(account, "member", 2);
    const pending = await mintV2(account, "pending");
    const legacy = await mintLegacy(account);
    expect(pending.row.status).toBe("pending_choice");
    expect(legacy.row.status).toBe("unslotted_legacy");
    expect(await registry.revokeByToken(pending.token)).toBe("revoked");
    await elapseDeadline(legacy.row.id);
    await setRole(account, "admin");
    expect(
      (
        await registry.maybeActivatePending({
          sessionId: pending.row.id,
          activateExpiresAt: futureExpiry(),
        })
      )?.status
    ).toBe("revoked");
    // An admin always has a slot — an elapsed legacy row is still not promoted...
    expect(
      (await registry.maybePromoteUnslotted(legacy.row.id))?.status
    ).toBe("unslotted_legacy");
    // ...the real path flips it through the expirer instead.
    await expect(authByCookie(legacy.token)).rejects.toMatchObject({
      reason: "invalid_session_token",
    });
    await expect(authByCookie(pending.token)).rejects.toMatchObject({
      reason: "session_revoked",
    });
    expect(await viewOf(legacy.row.id)).toMatchObject({
      status: "superseded",
      revokedReason: "expired",
    });
    expect(await viewOf(pending.row.id)).toMatchObject({
      status: "revoked",
      revokedReason: "user_logout",
    });
    expect(await registry.listUserSessions(account.id, null)).toHaveLength(2);
  });

  // =====================================================================
  // Demotion back to the member quota via reconcile
  // =====================================================================
  it("demotes an account back to the member quota via reconcile once the DB role stops saying admin", async () => {
    const admin = await freshUser("admin");
    const five = await mintBurst(admin, "admin", 5);
    const base = Date.now();
    for (let i = 0; i < five.length; i++) {
      await seenAt(five[i].row.id, new Date(base - (4 - i) * MINUTE_MS));
    }
    expect(await counterOf(admin.id)).toBe(5);

    await setRole(admin, "user");

    // The first real request after the role change reconciles BEFORE rights are decided.
    expect((await authByCookie(five[4].token)).sessionRow?.status).toBe(
      "active"
    );
    expect((await authByCookie(five[0].token)).sessionRow?.status).toBe(
      "unslotted_legacy"
    );

    const rows = await sessionsOf(admin.id);
    expect(liveActiveIds(rows)).toEqual(idsOf(five.slice(3)));
    expect(
      rows
        .filter(r => r.status === "unslotted_legacy")
        .map(r => r.id)
        .sort((a, b) => a - b)
    ).toEqual(idsOf(five.slice(0, 3)));
    expect(
      rows.some(r => r.status === "revoked" || r.status === "superseded")
    ).toBe(false);
    expect(await counterOf(admin.id)).toBe(MEMBER_SLOTS);

    // Idempotent, and the allocator now answers with the member quota too.
    await registry.reconcileAfterFlagOn(admin.id);
    const extra = await mintV2(admin, "after demotion");
    expect(extra.row.status).toBe("pending_choice");
    expect(liveActiveIds(await sessionsOf(admin.id))).toHaveLength(
      MEMBER_SLOTS
    );
    expect(await counterOf(admin.id)).toBe(MEMBER_SLOTS);
  });

  // =====================================================================
  // Expired rows are omitted — from the quota, reconcile and the current-login list
  // =====================================================================
  it("omits expired rows from the quota, reconcile and the current-login list", async () => {
    const member = await freshUser("user");
    const a = await mintV2(member, "A");
    const b = await mintV2(member, "B");
    const c = await mintV2(member, "C");
    expect(c.row.status).toBe("pending_choice");
    // A's DB deadline elapsed; the expirer has not run, so it still reads status 'active'.
    await elapseDeadline(a.row.id);

    // The pending row's next request claims the slot A no longer holds.
    expect((await authByCookie(c.token)).sessionRow?.status).toBe("active");
    expect(await counterOf(member.id)).toBe(MEMBER_SLOTS);
    await registry.reconcileAfterFlagOn(member.id);
    expect(liveActiveIds(await sessionsOf(member.id))).toEqual(idsOf([b, c]));
    expect(
      (await registry.listUserSessions(member.id, null))
        .map(s => s.id)
        .sort((x, y) => x - y)
    ).toEqual(idsOf([b, c]));

    // The expirer is idempotent; the flipped row is terminal and its cookie is dead.
    expect(await registry.expireRowIfPastDeadline(a.row.id)).toBe(true);
    expect(await registry.expireRowIfPastDeadline(a.row.id)).toBe(false);
    expect(await viewOf(a.row.id)).toMatchObject({
      status: "superseded",
      revokedReason: "expired",
    });
    await expect(authByCookie(a.token)).rejects.toMatchObject({
      reason: "session_revoked",
    });
    expect((await viewOf(b.row.id)).status).toBe("active");

    // The same for an admin: an elapsed row is not counted and never resurrected.
    const admin = await freshUser("admin");
    const three = await mintBurst(admin, "admin", 3);
    await Promise.all([
      elapseDeadline(three[0].row.id),
      elapseDeadline(three[1].row.id),
    ]);
    const freshLogin = await mintV2(admin, "fresh");
    expect(freshLogin.row.status).toBe("active");
    expect(await counterOf(admin.id)).toBe(2);
    await registry.reconcileAfterFlagOn(admin.id);
    expect(
      (await registry.listUserSessions(admin.id, null))
        .map(s => s.id)
        .sort((x, y) => x - y)
    ).toEqual(idsOf([three[2], freshLogin]));
  });

  // =====================================================================
  // No cross-user displacement
  // =====================================================================
  it("keeps other accounts and their reading leases isolated during rotation, revoke and chooser actions", async () => {
    const admin = await freshUser("admin");
    const other = await freshUser("user");
    const [a] = await mintBurst(other, "reader", 2);
    const p = await mintV2(other, "third");
    await db
      .insert(readingLeases)
      .values({
        userId: other.id,
        holderSessionId: a.row.id,
        expiresAt: futureExpiry(),
      });
    const rotated = await mintV2(admin, "admin", { rotateRowId: a.row.id });
    expect(rotated.row.status).toBe("active");
    expect(
      await registry.revokeOwnSession({ userId: admin.id, sessionId: a.row.id })
    ).toBe(false);
    expect(
      (
        await registry.resolveThirdLogin({
          callerSessionId: p.row.id,
          displaceSessionId: rotated.row.id,
          activateExpiresAt: futureExpiry(),
        })
      ).ok
    ).toBe(false);
    expect((await viewOf(a.row.id)).status).toBe("active");
    expect((await viewOf(p.row.id)).status).toBe("pending_choice");
    expect((await viewOf(rotated.row.id)).status).toBe("active");
    const [lease] = await db
      .select()
      .from(readingLeases)
      .where(eq(readingLeases.userId, other.id));
    expect(lease).toMatchObject({ holderSessionId: a.row.id, leaseVersion: 1 });
  });
});
