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
// IPE-PLUGIN-002E-R5: triggers on `episodes` that belong to committed
// migrations, not to the shadow model. Each is accepted only as this exact
// definition - name, table, timing, event and statement, compared like the
// triggers above - so an unknown or altered trigger on the source table is
// still refused. 0085_plugin_draft_rollback_guard keeps the proof of a first
// publication across an application rollback; it writes no metadata.
// hybridHealthMetadataOperator.test.ts pins the statement to the migration file.
const sourceTriggerDefinitions = [
  ["ipe_episode_first_published_bu", "BEFORE UPDATE", "SET NEW.firstPublishedAt = CASE WHEN OLD.draftProvenance = 'tracked' OR NEW.draftProvenance = 'tracked' THEN COALESCE(OLD.firstPublishedAt, NEW.firstPublishedAt, CASE WHEN OLD.isPublished = 1 OR NEW.isPublished = 1 OR OLD.publishedAt IS NOT NULL OR NEW.publishedAt IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END) ELSE NEW.firstPublishedAt END"],
];
// An accepted name is watched on every table, as the three above always
// were: the name on another table is a mismatch, never a stranger to ignore.
const watchedNames = [...triggers, ...sourceTriggerDefinitions].map(t => `'${t[0]}'`).join(",");

// Preserve quoted literal contents and token boundaries during comparison.
export function normalizeTriggerSql(value) {
  const tokens = String(value).match(/'(?:''|[^'])*'|[a-zA-Z_][a-zA-Z_0-9]*|`[^`]+`|<>|!=|<=|>=|[^\s]/g) ?? [];
  const keywords=new Set(["INSERT","INTO","VALUES","ON","DUPLICATE","KEY","UPDATE","BEGIN","DELETE","FROM","WHERE","AND","END","TRIM","COALESCE","NEW","OLD"]);
  if(tokens.at(-1)===";")tokens.pop();
  return JSON.stringify(tokens.map(t=>{
    if(t.startsWith("'"))return t;
    const identifier=t.replace(/^`|`$/g,"");
    return keywords.has(identifier.toUpperCase())?identifier.toUpperCase():identifier;
  }));
}
const definitions = {
  hybridHealthMetadata: [["id","int"],["novelId","int"],["hasPlaintext","tinyint"],["hasLegacyFile","tinyint"],["saleMode","enum('chapter','package')"],["isPublished","tinyint"]],
  hybridHealthMetadataState: [["id","int"],["lastEpisodeId","int"],["complete","tinyint"],["version","int"]],
};
function normalizedType(value) { return String(value).replace(/^(int|tinyint)\(\d+\)$/i,(_,t)=>t.toLowerCase()); }
export async function inspectHybridHealthSchema(connection, requireInstalled = false) {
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

    const [columns] = await connection.query("SELECT TABLE_NAME AS tbl,COLUMN_NAME AS col,COLUMN_TYPE AS typ,IS_NULLABLE AS nullable,EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('episodes','hybridHealthMetadata','hybridHealthMetadataState') ORDER BY ORDINAL_POSITION");
    const sourceCols = new Map(columns.filter(c=>c.tbl==="episodes").map(c=>[c.col,c]));
    for(const [name,type] of [["id","int"],["novelId","int"],["saleMode","enum('chapter','package')"],["isPublished","tinyint"],["content","mediumtext"],["fileUrl","text"]]) {
      const col=sourceCols.get(name);
      if(!col || normalizedType(col.typ)!==type || (["id","novelId","saleMode","isPublished"].includes(name)&&col.nullable!=="NO")) throw new Error("Incompatible episode column: "+name);
    }
    const [indexes] = await connection.query("SELECT TABLE_NAME AS tbl,INDEX_NAME AS idx,COLUMN_NAME AS col,SEQ_IN_INDEX AS seq,NON_UNIQUE AS nonUnique,SUB_PART AS prefix FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('episodes','hybridHealthMetadata','hybridHealthMetadataState','purchases','episodePurchases') ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX");
    function exactIndex(table,name,cols,unique) {
      const actual=indexes.filter(r=>r.tbl===table&&r.idx===name);
      return actual.length===cols.length&&actual.every((r,i)=>r.col===cols[i]&&Number(r.seq)===i+1&&r.prefix==null&&Number(r.nonUnique)===(unique?0:1));
    }
    if(!exactIndex("episodes","PRIMARY",["id"],true)) throw new Error("Episode primary key mismatch");
    for(const table of ["purchases","episodePurchases"]) {
      if(!indexes.some(r=>r.tbl===table&&r.col==="episodeId"&&Number(r.seq)===1&&r.prefix==null)) throw new Error("Missing entitlement index: "+table);
    }
    for(const [table,definition] of Object.entries(definitions)) {
      if(!engines.has(table)) continue;
      const actual=columns.filter(c=>c.tbl===table);
      if(actual.length!==definition.length||actual.some((c,i)=>c.col!==definition[i][0]||normalizedType(c.typ)!==definition[i][1]||c.nullable!=="NO"||c.extra!=="")) throw new Error("Metadata column contract mismatch: "+table);
      if(!exactIndex(table,"PRIMARY",["id"],true)) throw new Error("Metadata primary key mismatch: "+table);
      if(table==="hybridHealthMetadata"&&!exactIndex(table,"hh_novel_health_idx",["novelId","hasPlaintext","hasLegacyFile","saleMode","id"],false)) throw new Error("Metadata health index mismatch");
      const allowed=table==="hybridHealthMetadata"?["PRIMARY","hh_novel_health_idx"]:["PRIMARY"];
      if(indexes.some(r=>r.tbl===table&&!allowed.includes(r.idx))) throw new Error("Unexpected metadata index: "+table);
    }
    const [constraints]=await connection.query("SELECT TABLE_NAME AS tbl,CONSTRAINT_NAME AS name,CONSTRAINT_TYPE AS kind FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('hybridHealthMetadata','hybridHealthMetadataState')");
    if(constraints.some(c=>c.kind!=="PRIMARY KEY"||c.name!=="PRIMARY"))throw new Error("Unexpected shadow constraint");
    const [actualTriggers]=await connection.query(`SELECT TRIGGER_NAME AS name,ACTION_TIMING AS timing,EVENT_MANIPULATION AS event,EVENT_OBJECT_TABLE AS tbl,ACTION_STATEMENT AS statement FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND (EVENT_OBJECT_TABLE IN ('episodes','hybridHealthMetadata','hybridHealthMetadataState') OR TRIGGER_NAME IN (${watchedNames}))`);
    const accepted=[...triggers,...sourceTriggerDefinitions];
    for(const row of actualTriggers) {
      const expected=accepted.find(t=>t[0]===row.name);
      if(!expected||row.tbl!=="episodes"||row.timing+" "+row.event!==expected[1]||normalizeTriggerSql(row.statement)!==normalizeTriggerSql(expected[2])) throw new Error("Unexpected or mismatched metadata/source trigger");
    }
    // Only the shadow model's own three triggers make an installation; an
    // accepted migration trigger never counts in their place.
    const metadataTriggers=actualTriggers.filter(row=>triggers.some(t=>t[0]===row.name));
    const acceptedSourceTriggers=actualTriggers.filter(row=>sourceTriggerDefinitions.some(t=>t[0]===row.name)).map(row=>row.name);
    let state=null;
    if(engines.has("hybridHealthMetadataState")){
      const [rows]=await connection.query("SELECT id,lastEpisodeId,complete,version FROM hybridHealthMetadataState LIMIT 2");
      if(rows.length>1||rows.some(r=>Number(r.id)!==1||Number(r.version)!==1||!Number.isSafeInteger(Number(r.lastEpisodeId))||Number(r.lastEpisodeId)<0||![0,1].includes(Number(r.complete)))) throw new Error("Invalid metadata state");
      state=rows[0]??null;
      if(state&&metadataTriggers.length!==3) throw new Error("Initialized metadata trigger missing");
    }
    if(requireInstalled&&(!state||metadataTriggers.length!==3||!engines.has("hybridHealthMetadata"))) throw new Error("Metadata installation incomplete");
    return {installed:!!state,complete:Number(state?.complete)===1,cursor:Number(state?.lastEpisodeId??0),triggerCount:metadataTriggers.length,sourceTriggers:acceptedSourceTriggers};
}

// Version 1 is immutable. Never replace live triggers or reset a checkpoint.
// A partial install can be resumed, but a previously initialized model with a
// missing or different trigger is rejected and requires a reviewed repair.
export async function installHybridHealthMetadata(connection) {
  const [lock] = await connection.query("SELECT GET_LOCK('ipenovel_hh_metadata_v1', 5) AS acquired");
  if (Number(lock[0]?.acquired) !== 1) throw new Error("Metadata installer lock unavailable");
  try {
    await inspectHybridHealthSchema(connection);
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
    await inspectHybridHealthSchema(connection);
    for (const [name, timing, statement] of triggers) {
      const [rows] = await connection.execute(
        "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=?",
        [name]
      );
      if (!rows.length) {
        if (state.length) throw new Error("Initialized metadata trigger missing: "+name);
        await connection.query("CREATE TRIGGER "+name+" "+timing+" ON episodes FOR EACH ROW "+statement);
      }
    }
    await inspectHybridHealthSchema(connection);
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
