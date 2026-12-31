// Under the existing migration lock. A prior partial DDL may have created the
// table before Drizzle wrote the marker. Never repair a conflicting table here.
export async function verifySportsEvidenceSchema(conn, allowAbsent = false) {
  const table = "sportsSettlementEvidence";
  const [tables] = await conn.query(
    `SELECT TABLE_NAME AS name, ENGINE AS engine, @@lower_case_table_names AS folding
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(?)`,
    [table]
  );
  if (allowAbsent && tables.length === 0) return;
  const fail = () => {
    throw new Error(
      "Migration 0089 requires the reviewed sportsSettlementEvidence definition"
    );
  };
  if (
    tables.length !== 1 ||
    tables[0].engine !== "InnoDB" ||
    (!Number(tables[0].folding) && tables[0].name !== table)
  )
    fail();

  const [columns] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS kind, IS_NULLABLE AS nullable,
            CHARACTER_SET_NAME AS charset, EXTRA AS extra
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION`,
    [table]
  );
  const expected = [
    ["matchId", /^int(?:\(11\))?$/, null],
    ["externalId", /^int(?:\(11\))?$/, null],
    ["body", /^text$/, "utf8mb4"],
    ["checksum", /^char\(64\)$/, "utf8mb4"],
  ];
  if (
    columns.length !== expected.length ||
    columns.some(
      (row, i) =>
        row.name !== expected[i][0] ||
        !expected[i][1].test(row.kind) ||
        row.charset !== expected[i][2] ||
        row.nullable !== "NO" ||
        row.extra
    )
  )
    fail();

  const [keys] = await conn.query(
    `SELECT INDEX_NAME AS idx, COLUMN_NAME AS col, SUB_PART AS prefixSize
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND NON_UNIQUE = 0`,
    [table]
  );
  if (
    keys.length !== 2 ||
    keys.some(k => k.prefixSize !== null) ||
    !keys.some(k => k.idx === "PRIMARY" && k.col === "matchId") ||
    !keys.some(
      k =>
        k.idx === "sportsSettlementEvidence_externalId_uq" &&
        k.col === "externalId"
    )
  )
    fail();
}
