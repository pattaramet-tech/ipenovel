// Shadow read-model provisioning. Never called by app startup or a read request.
// Caller must supply an explicitly approved, identity-checked connection.
const FIELDS = "id, novelId, hasPlaintext, hasLegacyFile, saleMode, isPublished";
const values = p => `${p}.id, ${p}.novelId, TRIM(COALESCE(${p}.content, '')) <> '', TRIM(COALESCE(${p}.fileUrl, '')) <> '', ${p}.saleMode, ${p}.isPublished`;
const update = "novelId=VALUES(novelId), hasPlaintext=VALUES(hasPlaintext), hasLegacyFile=VALUES(hasLegacyFile), saleMode=VALUES(saleMode), isPublished=VALUES(isPublished)";
const upsertNew = `INSERT INTO hybridHealthMetadata (${FIELDS}) VALUES (${values("NEW")}) ON DUPLICATE KEY UPDATE ${update}`;
const triggers = [
  // Delete first: rows touched during a partial install cannot become orphans.
  ["hh_metadata_ad", "AFTER DELETE", "DELETE FROM hybridHealthMetadata WHERE id=OLD.id"],
  ["hh_metadata_au", "AFTER UPDATE", `BEGIN DELETE FROM hybridHealthMetadata WHERE id=OLD.id AND OLD.id<>NEW.id; ${upsertNew}; END`],
  ["hh_metadata_ai", "AFTER INSERT", upsertNew],
];

// Version 1 is immutable. Never replace live triggers or reset a checkpoint.
// A partial install can be resumed, but a previously initialized model with a
// missing or different trigger is rejected and requires a reviewed repair.
export async function installHybridHealthMetadata(connection) {
  const [lock] = await connection.query("SELECT GET_LOCK('ipenovel_hh_metadata_v1', 5) AS acquired");
  if (Number(lock[0]?.acquired) !== 1) throw new Error("Metadata installer lock unavailable");
  try {
    const [tables] = await connection.query("SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('episodes','hybridHealthMetadata','hybridHealthMetadataState')");
    const engines = new Map(tables.map(row => [row.name, row.engine]));
    if (engines.get("episodes") !== "InnoDB") throw new Error("Transactional episode table required");
    if (engines.has("hybridHealthMetadataState") && !engines.has("hybridHealthMetadata")) {
      throw new Error("Metadata state exists without its shadow table; reviewed recovery required");
    }
    for (const table of ["hybridHealthMetadata", "hybridHealthMetadataState"]) {
      if (engines.has(table) && engines.get(table) !== "InnoDB") throw new Error("Nontransactional metadata table");
    }
    // InnoDB cascades do not invoke triggers. Refuse an incompatible source
    // schema instead of serving stale metadata after a cascaded write.
    const [cascades] = await connection.query("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='episodes' AND (DELETE_RULE='CASCADE' OR UPDATE_RULE IN ('CASCADE','SET NULL') OR DELETE_RULE='SET NULL')");
    if (cascades.length) throw new Error("Episode cascading writes require a reviewed metadata strategy");
    await connection.query(`CREATE TABLE IF NOT EXISTS hybridHealthMetadata (
      id INT NOT NULL PRIMARY KEY, novelId INT NOT NULL,
      hasPlaintext BOOLEAN NOT NULL, hasLegacyFile BOOLEAN NOT NULL,
      saleMode ENUM('chapter','package') NOT NULL, isPublished BOOLEAN NOT NULL,
      INDEX hh_novel_health_idx (novelId, hasPlaintext, hasLegacyFile, saleMode, id)
    ) ENGINE=InnoDB`);
    await connection.query(`CREATE TABLE IF NOT EXISTS hybridHealthMetadataState (
      id INT NOT NULL PRIMARY KEY, lastEpisodeId INT NOT NULL, complete BOOLEAN NOT NULL, version INT NOT NULL
    ) ENGINE=InnoDB`);
    const [state] = await connection.query("SELECT version FROM hybridHealthMetadataState WHERE id=1");
    if (state.length && Number(state[0].version) !== 1) throw new Error("Unsupported metadata version");
    const normalize = value => String(value).replace(/[`\s;]+/g, "").toLowerCase();
    for (const [name, timing, statement] of triggers) {
      const [rows] = await connection.execute(
        "SELECT ACTION_TIMING, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=?",
        [name]
      );
      if (rows.length) {
        const row = rows[0];
        if (row.EVENT_OBJECT_TABLE !== "episodes" || row.ACTION_TIMING+" "+row.EVENT_MANIPULATION !== timing ||
            normalize(row.ACTION_STATEMENT) !== normalize(statement)) {
          throw new Error("Metadata trigger definition mismatch: "+name);
        }
      } else {
        if (state.length) throw new Error("Initialized metadata trigger missing: "+name);
        await connection.query(`CREATE TRIGGER ${name} ${timing} ON episodes FOR EACH ROW ${statement}`);
      }
    }
    await connection.query("INSERT IGNORE INTO hybridHealthMetadataState (id,lastEpisodeId,complete,version) VALUES (1,0,0,1)");
  } finally {
    await connection.query("SELECT RELEASE_LOCK('ipenovel_hh_metadata_v1')");
  }
}

// One transaction, one persisted checkpoint, no OFFSET and no raw text
// returned. Locks source rows first, exactly like episode writes/triggers.
// If a transaction fails, neither metadata nor cursor is advanced.
export async function backfillHybridHealthBatch(connection, batchSize = 100) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new Error("Invalid batch size");
  await connection.beginTransaction();
  try {
    const [states] = await connection.query("SELECT lastEpisodeId AS checkpoint,complete,version FROM hybridHealthMetadataState WHERE id=1 FOR UPDATE");
    const state = states[0];
    if (!state || Number(state.version) !== 1) throw new Error("Metadata state unavailable");
    if (Number(state.complete) === 1) {
      await connection.commit();
      return { count: 0, cursor: Number(state.checkpoint), complete: true };
    }
    // mysql2 binds JS numbers as DOUBLE; MySQL can reject a bound LIMIT.
    // Render only the validated integer 1..100; keep the cursor bound.
    const [rows] = await connection.execute(
      `SELECT id,novelId,TRIM(COALESCE(content,'')) <> '' AS hasPlaintext,
      TRIM(COALESCE(fileUrl,'')) <> '' AS hasLegacyFile,saleMode,isPublished
      FROM episodes WHERE id>? ORDER BY id LIMIT ${batchSize} FOR UPDATE`,
      [Number(state.checkpoint)]
    );
    if (rows.length) {
      const params = rows.flatMap(row => [row.id,row.novelId,row.hasPlaintext,row.hasLegacyFile,row.saleMode,row.isPublished]);
      await connection.execute(`INSERT INTO hybridHealthMetadata (${FIELDS}) VALUES ${rows.map(() => "(?,?,?,?,?,?)").join(",")} ON DUPLICATE KEY UPDATE ${update}`, params);
    }
    const cursor = rows.length ? Number(rows[rows.length-1].id) : Number(state.checkpoint);
    // A final empty scan proves the historical keyset is exhausted. Any
    // concurrently inserted rows are maintained by the already-live triggers.
    const complete = rows.length === 0;
    await connection.execute("UPDATE hybridHealthMetadataState SET lastEpisodeId=?, complete=? WHERE id=1", [cursor, Number(complete)]);
    await connection.commit();
    return { count: rows.length, cursor, complete };
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}
