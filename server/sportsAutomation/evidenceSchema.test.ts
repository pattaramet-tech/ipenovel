import { describe, expect, it } from "vitest";
import { verifySportsEvidenceSchema } from "../../scripts/lib/sportsEvidenceSchema.mjs";

const TABLE = "sportsSettlementEvidence";
const UNIQUE_INDEX = `${TABLE}_externalId_uq`;

type Row = Record<string, unknown>;

const baseTable: Row = {
  name: TABLE,
  engine: "InnoDB",
  folding: 0,
};

const baseColumns: Row[] = [
  { name: "matchId", kind: "int", charset: null, nullable: "NO", extra: "" },
  {
    name: "externalId",
    kind: "int(11)",
    charset: null,
    nullable: "NO",
    extra: "",
  },
  { name: "body", kind: "text", charset: "utf8mb4", nullable: "NO", extra: "" },
  {
    name: "checksum",
    kind: "char(64)",
    charset: "utf8mb4",
    nullable: "NO",
    extra: "",
  },
];

const baseIndexes: Row[] = [
  { idx: "PRIMARY", col: "matchId", prefixSize: null },
  { idx: UNIQUE_INDEX, col: "externalId", prefixSize: null },
];

const VIEW_SEQUENCE = ["tables", "columns", "indexes"] as const;
type ViewName = (typeof VIEW_SEQUENCE)[number];

const VIEW_TOKENS: Record<ViewName, string> = {
  tables: "TABLES",
  columns: "COLUMNS",
  indexes: "STATISTICS",
};

const DEFAULT_ROWS: Record<ViewName, unknown[]> = {
  tables: [baseTable],
  columns: baseColumns,
  indexes: baseIndexes,
};

const FORBIDDEN_SQL =
  /\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|REPLACE|GRANT|REVOKE|CALL|LOCK|UNLOCK)\b/i;

type QueryCall = { sql: string; params: unknown };
type Fixtures = Partial<Record<ViewName, unknown[]>>;

interface FakeConn {
  calls: QueryCall[];
  query(sql: string, params?: unknown[]): Promise<[unknown[]]>;
}

function fakeConn(fixtures: Fixtures = {}): FakeConn {
  const calls: QueryCall[] = [];
  let queryIndex = 0;

  return {
    calls,
    async query(sql: string, params?: unknown[]): Promise<[unknown[]]> {
      calls.push({
        sql,
        params: params === undefined ? undefined : [...params],
      });

      const view = VIEW_SEQUENCE[queryIndex];
      if (!view) {
        throw new Error(`Unexpected extra query: ${sql}`);
      }

      const token = VIEW_TOKENS[view];
      if (
        !/^\s*SELECT\b/i.test(sql) ||
        !/information_schema/i.test(sql) ||
        !new RegExp(`\\b${token}\\b`, "i").test(sql)
      ) {
        throw new Error(`Unexpected ${view} query: ${sql}`);
      }
      if (FORBIDDEN_SQL.test(sql)) {
        throw new Error(`Expected a read-only query, got: ${sql}`);
      }
      if (
        !Array.isArray(params) ||
        params.length !== 1 ||
        params[0] !== TABLE
      ) {
        throw new Error(`Unexpected query params: ${JSON.stringify(params)}`);
      }

      queryIndex += 1;
      return [fixtures[view] ?? DEFAULT_ROWS[view]];
    },
  };
}

function expectOnlyReadOnlySchemaQueries(conn: FakeConn): void {
  expect(conn.calls.length).toBeGreaterThan(0);
  for (const call of conn.calls) {
    expect(call.sql.trim()).toMatch(/^SELECT\b/i);
    expect(call.sql).toMatch(/information_schema/i);
    expect(call.sql).not.toMatch(FORBIDDEN_SQL);
    expect(call.params).toEqual([TABLE]);
  }
}

async function expectSchemaError0089(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  if (!(caught instanceof Error)) {
    throw new Error(
      `Expected a rejected Error containing 0089, received: ${String(caught)}`
    );
  }
  expect(caught.message).toContain("0089");
}

describe("verifySportsEvidenceSchema", () => {
  it("accepts the valid schema with only read-only information_schema SELECTs in order", async () => {
    const conn = fakeConn();

    await expect(
      verifySportsEvidenceSchema(conn, false)
    ).resolves.toBeUndefined();

    expect(conn.calls).toHaveLength(3);
    expect(conn.calls[0]?.sql).toMatch(/\bTABLES\b/i);
    expect(conn.calls[1]?.sql).toMatch(/\bCOLUMNS\b/i);
    expect(conn.calls[2]?.sql).toMatch(/\bSTATISTICS\b/i);
    expectOnlyReadOnlySchemaQueries(conn);
  });

  it("accepts int and int(11) for the integer columns", async () => {
    const columns = baseColumns.map(column => {
      if (column.name === "matchId") return { ...column, kind: "int(11)" };
      if (column.name === "externalId") return { ...column, kind: "int" };
      return column;
    });
    const conn = fakeConn({ columns });

    await expect(
      verifySportsEvidenceSchema(conn, false)
    ).resolves.toBeUndefined();
  });

  it("accepts a missing table only when allowMissing is true", async () => {
    const conn = fakeConn({ tables: [] });

    await expect(
      verifySportsEvidenceSchema(conn, true)
    ).resolves.toBeUndefined();
    expectOnlyReadOnlySchemaQueries(conn);
    expect(conn.calls[0]?.sql).toMatch(/\bTABLES\b/i);
  });

  it("rejects a missing table with 0089 when allowMissing is false", async () => {
    const conn = fakeConn({ tables: [] });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
    expectOnlyReadOnlySchemaQueries(conn);
  });

  it("still validates a present table when allowMissing is true", async () => {
    const conn = fakeConn({ tables: [{ ...baseTable, engine: "MyISAM" }] });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, true));
  });

  it("rejects a wrong table engine", async () => {
    const conn = fakeConn({ tables: [{ ...baseTable, engine: "MyISAM" }] });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });

  it("rejects a nullable column", async () => {
    const columns = baseColumns.map(column =>
      column.name === "body" ? { ...column, nullable: "YES" } : column
    );
    const conn = fakeConn({ columns });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });

  it("rejects a checksum column with the wrong length", async () => {
    const columns = baseColumns.map(column =>
      column.name === "checksum" ? { ...column, kind: "char(32)" } : column
    );
    const conn = fakeConn({ columns });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });

  it("rejects an unexpected column", async () => {
    const columns = baseColumns.map(column =>
      column.name === "checksum" ? { ...column, name: "digest" } : column
    );
    const conn = fakeConn({ columns });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });

  it("rejects a missing unique externalId index", async () => {
    const conn = fakeConn({ indexes: baseIndexes.slice(0, 1) });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });

  it("rejects a composite unique externalId index", async () => {
    const conn = fakeConn({
      indexes: [
        ...baseIndexes,
        { idx: UNIQUE_INDEX, col: "body", prefixSize: null },
      ],
    });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });

  it("rejects a prefix unique externalId index", async () => {
    const indexes = baseIndexes.map(row =>
      row.idx === UNIQUE_INDEX ? { ...row, prefixSize: 16 } : row
    );
    const conn = fakeConn({ indexes });

    await expectSchemaError0089(verifySportsEvidenceSchema(conn, false));
  });
});
