import { confirmationDigest } from "./confirmation";
import { describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb, getTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import {
  walletAccounts,
  walletTransactions,
  walletTopups,
  pointsTransactions,
  coupons,
  couponUsages,
  orders,
  payments,
  purchases,
  episodePurchases,
  sportsMatchRewards,
  sportsSettlementEvidence,
  sportsCompetitions,
  sportsMatches,
  sportsMatchVotes,
  sportsTeams,
  users,
} from "../../drizzle/schema";
import { voteStatsRouter } from "./voteStats";

type UserRole = "user" | "author" | "admin";

function contextFor(user: TrpcContext["user"]): TrpcContext {
  return {
    user,
    authSession: null,
    authSessionExpiresAt: null,
    req: { headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

async function moneySnapshot() {
  const db = await ensureVerifiedTestDb();
  const before = [
    await db.select().from(walletAccounts).orderBy(walletAccounts.id),
    await db.select().from(walletTransactions).orderBy(walletTransactions.id),
    await db.select().from(walletTopups).orderBy(walletTopups.id),
    await db.select().from(pointsTransactions).orderBy(pointsTransactions.id),
    await db.select().from(coupons).orderBy(coupons.id),
    await db.select().from(couponUsages).orderBy(couponUsages.id),
    await db.select().from(orders).orderBy(orders.id),
    await db.select().from(payments).orderBy(payments.id),
    await db.select().from(purchases).orderBy(purchases.id),
    await db.select().from(episodePurchases).orderBy(episodePurchases.id),
    await db.select().from(sportsMatches).orderBy(sportsMatches.id),
    await db.select().from(sportsMatchVotes).orderBy(sportsMatchVotes.id),
    await db.select().from(sportsMatchRewards).orderBy(sportsMatchRewards.id),
    await db
      .select()
      .from(sportsSettlementEvidence)
      .orderBy(sportsSettlementEvidence.matchId),
  ];
  // Tests report only the digest, never the records behind it.
  return confirmationDigest(JSON.stringify(before));
}

function insertedId(result: unknown): number {
  const id = Number(
    (result as any)?.[0]?.insertId ?? (result as any)?.insertId
  );
  if (!Number.isInteger(id) || id <= 0)
    throw new Error("Failed to extract inserted integration fixture id");
  return id;
}

describe("vote stats catalog integration", () => {
  it("serves real admin report and filtered CSV by league and match with duplicate names, team aliases and role guards", async () => {
    // The integration project's setupfile already points server/db.getDb()
    // at this same verified test connection, so the router's real catalogData
    // path executes its real Drizzle joins against disposable SQL.
    const db = await ensureVerifiedTestDb();
    expect(getTestDb()).toBe(db);
    expect(await (await import("../db")).getDb()).toBe(db);

    const created = {
      competitions: [] as number[],
      teams: [] as number[],
      matches: [] as number[],
      votes: [] as number[],
      users: [] as number[],
    };

    async function createUser(
      role: UserRole,
      overrides: { name?: string; email?: string } = {}
    ) {
      const user = await createTestUser({
        name: overrides.name,
        email: overrides.email,
        role,
      });
      created.users.push(user.id);
      const [row] = await db.select().from(users).where(eq(users.id, user.id));
      return row;
    }

    try {
      const tag = uniqueTestTag("stats");
      const admin = await createUser("admin");
      const author = await createUser("author");
      const regular = await createUser("user");

      const competitionA = insertedId(
        await db.insert(sportsCompetitions).values({
          code: `${tag}_A`.slice(0, 80),
          name: `Competition A ${tag}`,
        })
      );
      created.competitions.push(competitionA);

      const competitionB = insertedId(
        await db.insert(sportsCompetitions).values({
          code: `${tag}_B`.slice(0, 80),
          name: `Competition B ${tag}`,
        })
      );
      created.competitions.push(competitionB);

      // Team alias override: sportsTeams.name differs from the legacy
      // homeTeamName/awayTeamName snapshot stored on sportsMatches.
      const homeTeam = insertedId(
        await db.insert(sportsTeams).values({
          code: `${tag}_H`.slice(0, 80),
          name: `Alias Home ${tag}`,
        })
      );
      created.teams.push(homeTeam);

      const awayTeam = insertedId(
        await db.insert(sportsTeams).values({
          code: `${tag}_W`.slice(0, 80),
          name: `Alias Away ${tag}`,
        })
      );
      created.teams.push(awayTeam);

      const kickoff = new Date("2026-04-05T12:00:00.000Z");
      const settledMatch = insertedId(
        await db.insert(sportsMatches).values({
          title: `Settled ${tag}`,
          competitionId: competitionA,
          homeTeamId: homeTeam,
          awayTeamId: awayTeam,
          homeTeamName: "Legacy Home Snapshot",
          awayTeamName: "Legacy Away Snapshot",
          matchStartAt: kickoff,
          voteDeadlineAt: new Date(kickoff.getTime() - 30 * 60_000),
          voteCostPoints: "0.00",
          rewardKind: "points",
          rewardPointsAmount: "5.00",
          status: "settled",
          result: "home_win",
        })
      );
      created.matches.push(settledMatch);

      const pendingMatch = insertedId(
        await db.insert(sportsMatches).values({
          title: `Pending ${tag}`,
          competitionId: competitionA,
          homeTeamId: homeTeam,
          awayTeamId: awayTeam,
          homeTeamName: "Legacy Home Snapshot",
          awayTeamName: "Legacy Away Snapshot",
          matchStartAt: new Date(kickoff.getTime() + 86_400_000),
          voteDeadlineAt: new Date(
            kickoff.getTime() + 86_400_000 - 30 * 60_000
          ),
          voteCostPoints: "0.00",
          rewardKind: "points",
          rewardPointsAmount: "5.00",
          status: "open",
        })
      );
      created.matches.push(pendingMatch);

      const otherLeagueMatch = insertedId(
        await db.insert(sportsMatches).values({
          title: `Other League ${tag}`,
          competitionId: competitionB,
          homeTeamId: homeTeam,
          awayTeamId: awayTeam,
          homeTeamName: "Legacy Home Snapshot",
          awayTeamName: "Legacy Away Snapshot",
          matchStartAt: new Date(kickoff.getTime() + 2 * 86_400_000),
          voteDeadlineAt: new Date(
            kickoff.getTime() + 2 * 86_400_000 - 30 * 60_000
          ),
          voteCostPoints: "0.00",
          rewardKind: "points",
          rewardPointsAmount: "5.00",
          status: "settled",
          result: "draw",
        })
      );
      created.matches.push(otherLeagueMatch);

      const duplicateA = await createUser("user", {
        name: `Same Name ${tag}`,
      });
      const duplicateB = await createUser("user", {
        name: `Same Name ${tag}`,
      });
      const injectionUser = await createUser("user", {
        name: `\t =cmd,foo"test ${tag}`,
        email: `private-${tag}@example.test`,
      });
      const unicodeUser = await createUser("user", {
        name: `น้ำใจ ${tag}`,
      });

      const votes = [
        // Use the same account in another league so a missed league filter changes the totals.
        {
          matchId: otherLeagueMatch,
          userId: duplicateA.id,
          prediction: "draw" as const,
          status: "won" as const,
        },
        // Settled match: duplicate display names but distinct account IDs.
        {
          matchId: settledMatch,
          userId: duplicateA.id,
          prediction: "home_win" as const,
          status: "won" as const,
        },
        {
          matchId: settledMatch,
          userId: duplicateB.id,
          prediction: "away_win" as const,
          status: "lost" as const,
        },
        // Pending match: same user has a pending vote; must count separately
        // in pending and not leak into settled counters.
        {
          matchId: pendingMatch,
          userId: duplicateA.id,
          prediction: "draw" as const,
          status: "pending" as const,
        },
        // Spreadsheet formula in a display name.
        {
          matchId: settledMatch,
          userId: injectionUser.id,
          prediction: "draw" as const,
          status: "lost" as const,
        },
        {
          matchId: pendingMatch,
          userId: unicodeUser.id,
          prediction: "away_win" as const,
          status: "pending" as const,
        },
      ];
      for (const vote of votes) {
        created.votes.push(
          insertedId(await db.insert(sportsMatchVotes).values(vote))
        );
      }

      const before = await moneySnapshot();
      const api = voteStatsRouter(() => null).createCaller(contextFor(admin));

      // Keep all fixtures for the dropdown but scope the counts to the selected league.
      const leagueReport = await api.report({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: null,
      });
      expect(leagueReport.league).toBe(`Competition A ${tag}`);
      expect(leagueReport.count).toBe(5);
      expect(leagueReport.rows).toHaveLength(4);
      // `fixtures` is the full selector catalog; the League A matches must be
      // present with resolved team names and the other-league match is not
      // counted in rows below.
      const reportFixtureIds = leagueReport.fixtures.map(f => f.id);
      expect(reportFixtureIds).toContain(settledMatch);
      expect(reportFixtureIds).toContain(pendingMatch);
      expect(
        leagueReport.fixtures.find(f => f.id === settledMatch)
      ).toMatchObject({
        home: `Alias Home ${tag}`,
        away: `Alias Away ${tag}`,
        status: "settled",
        result: "home_win",
      });

      const dupRows = leagueReport.rows.filter(
        r => r.name === `Same Name ${tag}`
      );
      expect(dupRows).toHaveLength(2);
      expect(dupRows.map(r => r.code).sort()).toEqual(
        [`U-${duplicateA.id}`, `U-${duplicateB.id}`].sort()
      );
      const dupA = dupRows.find(r => r.code === `U-${duplicateA.id}`)!;
      expect(dupA).toMatchObject({
        won: 1,
        lost: 0,
        pending: 1,
        void: 0,
        total: 2,
      });
      const dupB = dupRows.find(r => r.code === `U-${duplicateB.id}`)!;
      expect(dupB).toMatchObject({
        won: 0,
        lost: 1,
        pending: 0,
        void: 0,
        total: 1,
      });

      // Pending vote stays pending; settled match winner/loser are graded.
      const pendingRow = leagueReport.rows.find(
        r => r.code === `U-${unicodeUser.id}`
      )!;
      expect(pendingRow).toMatchObject({
        pending: 1,
        total: 1,
        won: 0,
        lost: 0,
      });

      // Private email must never appear in the report payload.
      expect(JSON.stringify(leagueReport)).not.toContain("private-");
      const injectionRow = leagueReport.rows.find(
        r => r.code === `U-${injectionUser.id}`
      )!;
      expect(injectionRow).toMatchObject({ total: 1, lost: 1 });

      // 2) Match-level report uses actual team aliases (not legacy snapshot
      // names), returns Thai home/away labels and per-choice totals.
      const matchReport = await api.report({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: settledMatch,
      });
      expect(matchReport.match).toMatchObject({
        id: settledMatch,
        home: `Alias Home ${tag}`,
        away: `Alias Away ${tag}`,
        status: "settled",
        result: "home_win",
      });
      expect(matchReport.match!.home).not.toBe("Legacy Home Snapshot");
      expect(matchReport.match!.away).not.toBe("Legacy Away Snapshot");
      expect(matchReport.totals).toEqual({
        home_win: 1,
        draw: 1,
        away_win: 1,
      });
      const matchDupA = matchReport.rows.find(
        r => r.code === `U-${duplicateA.id}`
      )!;
      expect(matchDupA).toMatchObject({
        choice: "home_win",
        grade: "won",
        won: 1,
        lost: 0,
        pending: 0,
        total: 1,
      });
      const matchDupB = matchReport.rows.find(
        r => r.code === `U-${duplicateB.id}`
      )!;
      expect(matchDupB).toMatchObject({
        choice: "away_win",
        grade: "lost",
      });

      // Pending match report: no winner/loser yet.
      const pendingReport = await api.report({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: pendingMatch,
      });
      expect(pendingReport.match).toMatchObject({
        id: pendingMatch,
        status: "open",
      });
      expect(pendingReport.rows.every(r => r.grade === "pending")).toBe(true);
      expect(pendingReport.totals).toEqual({
        home_win: 0,
        draw: 1,
        away_win: 1,
      });

      // Other league is excluded from the Competition A report.
      expect(otherLeagueMatch).not.toBe(0);
      const otherLeagueReport = await api.report({
        source: "catalog",
        league: `Competition B ${tag}`,
        matchId: null,
      });
      expect(otherLeagueReport.match).toBeNull();
      expect(otherLeagueReport.rows).toHaveLength(1);
      expect(otherLeagueReport.count).toBe(1);
      expect(otherLeagueReport.rows[0]).toMatchObject({
        code: "U-" + duplicateA.id,
        total: 1,
        won: 1,
        pending: 0,
      });
      await expect(
        api.exportCsv({
          source: "catalog",
          league: leagueReport.league,
          matchId: otherLeagueMatch,
          filter: { search: "", choice: "", grade: "" },
        })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // 3) Filtered CSV export at match level filters by search/choice/grade,
      // includes unicode safely and neutralizes spreadsheet injection.
      const csvAll = await api.exportCsv({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: settledMatch,
        filter: { search: "", choice: "", grade: "" },
      });
      expect(csvAll.count).toBe(3);
      expect(csvAll.csv.startsWith("\uFEFF")).toBe(true);
      expect(csvAll.csv).toContain("Alias Away");
      expect(csvAll.csv).toContain("ทายถูก");
      expect(csvAll.csv).not.toContain("Legacy Home Snapshot");
      expect(csvAll.csv).not.toContain("private-");
      expect(csvAll.csv).toContain("'");

      const csvLost = await api.exportCsv({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: settledMatch,
        filter: { search: "", choice: "away_win", grade: "lost" },
      });
      expect(csvLost.count).toBe(1);
      expect(csvLost.csv).toContain(`U-${duplicateB.id}`);
      expect(csvLost.csv).toContain(`Same Name ${tag}`);
      expect(csvLost.csv).not.toContain(`U-${duplicateA.id}`);

      const csvInjected = await api.exportCsv({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: settledMatch,
        filter: { search: "", choice: "draw", grade: "lost" },
      });
      expect(csvInjected.count).toBe(1);
      expect(csvInjected.csv).toContain(`U-${injectionUser.id}`);
      expect(csvInjected.csv).toContain("'");
      expect(csvInjected.csv).not.toContain("private-");
      // The leading tab is stripped before a spreadsheet formula guard.
      expect(csvInjected.csv).not.toMatch(/"\t =cmd/);
      expect(csvInjected.csv).toContain("'=cmd");

      const unicodeMatchCsv = await api.exportCsv({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: pendingMatch,
        filter: { search: `น้ำใจ`, choice: "away_win", grade: "pending" },
      });
      expect(unicodeMatchCsv.count).toBe(1);
      expect(unicodeMatchCsv.csv).toContain("น้ำใจ");
      expect(unicodeMatchCsv.csv).toContain(`U-${unicodeUser.id}`);

      // League-level CSV contains unicode display names and no private email.
      const leagueCsv = await api.exportCsv({
        source: "catalog",
        league: `Competition A ${tag}`,
        matchId: null,
        filter: { search: "น้ำใจ", choice: "", grade: "" },
      });
      expect(leagueCsv.count).toBe(1);
      expect(leagueCsv.csv).toContain("น้ำใจ");
      expect(leagueCsv.csv).not.toContain(`U-${duplicateA.id}`);
      expect(leagueCsv.csv).not.toContain("private-");

      // 4) Non-admin roles (and guests) are rejected before touching data,
      // for both report and export.
      for (const [caller, expectedCode] of [
        [contextFor(author), "FORBIDDEN"],
        [contextFor(regular), "FORBIDDEN"],
        [
          {
            user: null,
            authSession: null,
            authSessionExpiresAt: null,
            req: { headers: {} },
            res: {},
          } as TrpcContext,
          "UNAUTHORIZED",
        ],
      ] as const) {
        const denied = voteStatsRouter(() => null).createCaller(caller);
        await expect(
          denied.report({
            source: "catalog",
            league: `Competition A ${tag}`,
            matchId: null,
          })
        ).rejects.toMatchObject({ code: expectedCode });
        await expect(
          denied.exportCsv({
            source: "catalog",
            league: `Competition A ${tag}`,
            matchId: null,
            filter: { search: "", choice: "", grade: "" },
          })
        ).rejects.toMatchObject({ code: expectedCode });
      }
      expect(await moneySnapshot()).toBe(before);
    } finally {
      // Cleanup only exact IDs this test inserted, in child-before-parent order,
      // even when an assertion above throws.
      if (created.votes.length)
        await db
          .delete(sportsMatchVotes)
          .where(inArray(sportsMatchVotes.id, created.votes));
      if (created.matches.length)
        await db
          .delete(sportsMatches)
          .where(inArray(sportsMatches.id, created.matches));
      if (created.competitions.length)
        await db
          .delete(sportsCompetitions)
          .where(inArray(sportsCompetitions.id, created.competitions));
      if (created.teams.length)
        await db
          .delete(sportsTeams)
          .where(inArray(sportsTeams.id, created.teams));
      if (created.users.length)
        await db.delete(users).where(inArray(users.id, created.users));
    }
  });
});
