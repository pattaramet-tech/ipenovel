import { describe,it,expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { inspectHybridHealthSchema, normalizeTriggerSql } from "../../scripts/lib/hybridHealthMetadata.mjs";
import { parseOperatorOptions, liveIdentity } from "../../scripts/hybrid-health-metadata-operator-core";

const url="mysql://fixture:fixture@staging-db:3306/fixture";
const production="mysql://fixture:fixture@production-db:3306/fixture";
const env={
  DEPLOYMENT_ENVIRONMENT:"production-staging",DATABASE_URL:url,
  PRODUCTION_STAGING_DB_FINGERPRINT:databaseIdentityFingerprint(url),
  PRODUCTION_DB_FINGERPRINT:databaseIdentityFingerprint(production),
  HH_STAGING_SERVER_FINGERPRINT:"a".repeat(64),
  HH_PRODUCTION_SERVER_FINGERPRINT:"b".repeat(64),
};
describe("staging metadata operator",()=>{
  it("defaults to read-only preflight and bounded defaults",()=>{
    expect(parseOperatorOptions(env,[])).toMatchObject({mode:"preflight",batchSize:100,maxBatches:20,budgetMs:30000});
  });
  it.each(["production","preview","local-test","",undefined])("refuses environment %s before connection",value=>{
    expect(()=>parseOperatorOptions({...env,DEPLOYMENT_ENVIRONMENT:value},["install"])).toThrow();
  });
  it.each(["install","backfill"])("requires explicit approval for %s",mode=>{
    expect(()=>parseOperatorOptions(env,[mode])).toThrow();
    expect(parseOperatorOptions({...env,HH_STAGING_CONFIRM:"APPLY_STAGING_METADATA"},[mode]).mode).toBe(mode);
  });
  it("rejects collision and missing fingerprints",()=>{
    for(const override of [{DATABASE_URL:production},{PRODUCTION_DB_FINGERPRINT:env.PRODUCTION_STAGING_DB_FINGERPRINT},{PRODUCTION_STAGING_DB_FINGERPRINT:undefined},{HH_STAGING_SERVER_FINGERPRINT:undefined},{HH_PRODUCTION_SERVER_FINGERPRINT:undefined},{HH_PRODUCTION_SERVER_FINGERPRINT:env.HH_STAGING_SERVER_FINGERPRINT}]){
      expect(()=>parseOperatorOptions({...env,...override},[])).toThrow();
    }
  });
  it("rejects active reads, ambiguous modes and connection overrides",()=>{
    expect(()=>parseOperatorOptions({...env,HYBRID_HEALTH_METADATA_ENABLED:"1"},[])).toThrow();
    expect(()=>parseOperatorOptions(env,["drop"])).toThrow();
    expect(()=>parseOperatorOptions(env,["install","extra"])).toThrow();
    expect(()=>parseOperatorOptions({...env,DATABASE_URL:url+"?host=other"},[])).toThrow();
  });
  it.each(["0","101","1.5","1e2","-1","NaN","Infinity"," "])("rejects invalid batch size %s",HH_BATCH_SIZE=>{
    expect(()=>parseOperatorOptions({...env,HH_BATCH_SIZE},[])).toThrow();
  });
  it("bounds total work",()=>{
    for(const override of [{HH_MAX_BATCHES:"101"},{HH_BUDGET_SECONDS:"301"},{HH_PAUSE_MS:"1001"}]) expect(()=>parseOperatorOptions({...env,...override},["backfill"])).toThrow();
    expect(()=>parseOperatorOptions({...env,HH_MAX_BATCHES:"20001"},["audit"])).toThrow();
  });
  it("preserves SQL literal differences and token boundaries",()=>{
    expect(normalizeTriggerSql("NEW.id <> ''")).toBe(normalizeTriggerSql("new . id<>'';"));
    expect(normalizeTriggerSql("NEW.id <> ' '")).not.toBe(normalizeTriggerSql("NEW.id <> ''"));
    expect(normalizeTriggerSql("NEW.id <> 'A'")).not.toBe(normalizeTriggerSql("NEW.id <> 'a'"));
    expect(normalizeTriggerSql("a b")).not.toBe(normalizeTriggerSql("ab"));
  });
});

describe("operator engine identity compatibility",()=>{
  function fixture(version:string,uuid:string|null="fixture-uuid"){
    return {query:async(sql:string)=>[sql.includes("@@server_uuid")?[{uuid}]:[{db:"ipenovel_test",host:"fixture",serverId:1,version}]]} as unknown as Parameters<typeof liveIdentity>[0];
  }
  it.each(["8.0.46","8.4.11"])("accepts MySQL %s with server UUID",async version=>{
    expect(await liveIdentity(fixture(version))).toMatchObject({database:"ipenovel_test",engine:"MySQL"});
  });
  it("accepts MariaDB 11.4.10",async()=>{
    expect(await liveIdentity(fixture("11.4.10-MariaDB"))).toMatchObject({engine:"MariaDB"});
  });
  it.each(["8.1.0","9.0.0","5.7.44","10.11.0-MariaDB"])("refuses unqualified version %s",async version=>{
    await expect(liveIdentity(fixture(version))).rejects.toThrow("Unsupported staging engine");
  });
  it("still rejects missing MySQL UUID",async()=>{
    await expect(liveIdentity(fixture("8.4.11",null))).rejects.toThrow("MySQL server UUID unavailable");
  });
});

// IPE-PLUGIN-002E-R5: information_schema as a database at migration 0085
// answers it - the given triggers and, when installed, the two metadata tables.
describe("shadow schema trigger acceptance",()=>{
  type TriggerRow={name:string;timing:string;event:string;tbl:string;statement:string};
  const here=path.dirname(fileURLToPath(import.meta.url));
  const fields="id, novelId, hasPlaintext, hasLegacyFile, saleMode, isPublished";
  const values=(p:string)=>`${p}.id, ${p}.novelId, TRIM(COALESCE(${p}.content, '')) <> '', TRIM(COALESCE(${p}.fileUrl, '')) <> '', ${p}.saleMode, ${p}.isPublished`;
  const update="novelId=VALUES(novelId), hasPlaintext=VALUES(hasPlaintext), hasLegacyFile=VALUES(hasLegacyFile), saleMode=VALUES(saleMode), isPublished=VALUES(isPublished)";
  const upsert=`INSERT INTO hybridHealthMetadata (${fields}) VALUES (${values("NEW")}) ON DUPLICATE KEY UPDATE ${update}`;
  // The installer's three triggers, as an engine hands them back.
  const ad:TriggerRow={name:"hh_metadata_ad",timing:"AFTER",event:"DELETE",tbl:"episodes",statement:"DELETE FROM hybridHealthMetadata WHERE id=OLD.id"};
  const au:TriggerRow={name:"hh_metadata_au",timing:"AFTER",event:"UPDATE",tbl:"episodes",statement:`BEGIN DELETE FROM hybridHealthMetadata WHERE id=OLD.id AND OLD.id<>NEW.id; ${upsert}; END`};
  const ai:TriggerRow={name:"hh_metadata_ai",timing:"AFTER",event:"INSERT",tbl:"episodes",statement:upsert};
  const hybrid=[ad,au,ai];
  // Migration 0085's trigger, read from the migration file itself.
  const migration=readFileSync(path.resolve(here,"../../drizzle/0085_plugin_draft_rollback_guard.sql"),"utf8");
  const body=migration.slice(migration.indexOf("FOR EACH ROW")+"FOR EACH ROW".length).trim().replace(/;$/,"");
  const release:TriggerRow={name:"ipe_episode_first_published_bu",timing:"BEFORE",event:"UPDATE",tbl:"episodes",statement:body};
  const refused="Unexpected or mismatched metadata/source trigger";
  function database(triggers:TriggerRow[],installed=false){
    const column=(tbl:string,col:string,typ:string,nullable="NO")=>({tbl,col,typ,nullable,extra:""});
    const key=(tbl:string,idx:string,col:string,seq:number,nonUnique:number)=>({tbl,idx,col,seq,nonUnique,prefix:null});
    const tables=[{name:"episodes",engine:"InnoDB"},...(installed?[{name:"hybridHealthMetadata",engine:"InnoDB"},{name:"hybridHealthMetadataState",engine:"InnoDB"}]:[])];
    const columns=[
      column("episodes","id","int"),column("episodes","novelId","int"),column("episodes","saleMode","enum('chapter','package')"),column("episodes","isPublished","tinyint(1)"),
      column("episodes","content","mediumtext","YES"),column("episodes","fileUrl","text","YES"),
      ...(installed?[
        column("hybridHealthMetadata","id","int"),column("hybridHealthMetadata","novelId","int"),column("hybridHealthMetadata","hasPlaintext","tinyint(1)"),
        column("hybridHealthMetadata","hasLegacyFile","tinyint(1)"),column("hybridHealthMetadata","saleMode","enum('chapter','package')"),column("hybridHealthMetadata","isPublished","tinyint(1)"),
        column("hybridHealthMetadataState","id","int"),column("hybridHealthMetadataState","lastEpisodeId","int"),column("hybridHealthMetadataState","complete","tinyint(1)"),column("hybridHealthMetadataState","version","int"),
      ]:[]),
    ];
    const indexes=[
      key("episodes","PRIMARY","id",1,0),key("purchases","purchases_episodeId_idx","episodeId",1,1),key("episodePurchases","episodePurchases_episodeId_idx","episodeId",1,1),
      ...(installed?[
        key("hybridHealthMetadata","PRIMARY","id",1,0),key("hybridHealthMetadata","hh_novel_health_idx","novelId",1,1),key("hybridHealthMetadata","hh_novel_health_idx","hasPlaintext",2,1),
        key("hybridHealthMetadata","hh_novel_health_idx","hasLegacyFile",3,1),key("hybridHealthMetadata","hh_novel_health_idx","saleMode",4,1),key("hybridHealthMetadata","hh_novel_health_idx","id",5,1),
        key("hybridHealthMetadataState","PRIMARY","id",1,0),
      ]:[]),
    ];
    const answer=(sql:string)=>{
      if(sql.includes("information_schema.TABLES"))return tables;
      if(sql.includes("TABLE_CONSTRAINTS"))return [];
      if(sql.includes("REFERENTIAL_CONSTRAINTS"))return [];
      if(sql.includes("information_schema.COLUMNS"))return columns;
      if(sql.includes("information_schema.STATISTICS"))return indexes;
      if(sql.includes("information_schema.TRIGGERS")){
        // As the engine answers it: a row is visible when its table or its
        // name is in the query's IN list, so a narrowed query shows up here.
        const list=(column:string)=>Array.from((sql.match(new RegExp(column+" IN \\(([^)]*)\\)"))?.[1]??"").matchAll(/'([^']*)'/g),match=>match[1]!);
        const tables=list("EVENT_OBJECT_TABLE"),names=list("TRIGGER_NAME");
        return triggers.filter(row=>tables.includes(row.tbl)||names.includes(row.name));
      }
      if(sql.includes("FROM hybridHealthMetadataState"))return installed?[{id:1,lastEpisodeId:7,complete:0,version:1}]:[];
      throw new Error("a query the fixture does not answer: "+sql);
    };
    return {query:async(sql:string)=>[answer(sql)]} as unknown as Parameters<typeof inspectHybridHealthSchema>[0];
  }
  it("accepts the migration trigger beside an installation and counts only the shadow model's three",async()=>{
    expect(await inspectHybridHealthSchema(database([release,...hybrid],true),true)).toEqual({installed:true,complete:false,cursor:7,triggerCount:3,sourceTriggers:["ipe_episode_first_published_bu"]});
  });
  it("accepts a database that carries the migration trigger and no installation",async()=>{
    expect(await inspectHybridHealthSchema(database([release]))).toEqual({installed:false,complete:false,cursor:0,triggerCount:0,sourceTriggers:["ipe_episode_first_published_bu"]});
    await expect(inspectHybridHealthSchema(database([release]),true)).rejects.toThrow("Metadata installation incomplete");
  });
  it("keeps accepting an installation on a database without the migration trigger",async()=>{
    expect(await inspectHybridHealthSchema(database(hybrid,true),true)).toMatchObject({installed:true,triggerCount:3,sourceTriggers:[]});
  });
  it("pins the statement the library accepts to migration 0085",()=>{
    const library=readFileSync(path.resolve(here,"../../scripts/lib/hybridHealthMetadata.mjs"),"utf8");
    const accepted=library.match(/\["ipe_episode_first_published_bu", "BEFORE UPDATE", "([^"]*)"\]/)?.[1];
    expect(accepted,"the library's accepted statement").toBeDefined();
    expect(normalizeTriggerSql(accepted!)).toBe(normalizeTriggerSql(body));
  });
  const altered:[string,TriggerRow][]=[
    ["a changed literal",{...release,statement:body.replace("'tracked'","'untracked'")}],
    ["another stamp",{...release,statement:body.replace("CURRENT_TIMESTAMP","OLD.updatedAt")}],
    ["a dropped branch",{...release,statement:"SET NEW.firstPublishedAt = NEW.firstPublishedAt"}],
    ["another column",{...release,statement:"SET NEW.updatedAt = CURRENT_TIMESTAMP"}],
    ["no statement at all",{...release,statement:""}],
    ["another timing",{...release,timing:"AFTER"}],
    ["another event",{...release,event:"INSERT"}],
    ["another table",{...release,tbl:"hybridHealthMetadata"}],
  ];
  it.each(altered)("refuses the migration trigger with %s",async(_label,row)=>{
    await expect(inspectHybridHealthSchema(database([row]))).rejects.toThrow(refused);
    await expect(inspectHybridHealthSchema(database([row,...hybrid],true))).rejects.toThrow(refused);
  });
  const strangers:[string,TriggerRow][]=[
    ["on the source table",{name:"r5_stranger",timing:"BEFORE",event:"UPDATE",tbl:"episodes",statement:"SET NEW.title = NEW.title"}],
    ["on the metadata table",{name:"r5_stranger",timing:"BEFORE",event:"UPDATE",tbl:"hybridHealthMetadata",statement:"SET NEW.hasPlaintext = NEW.hasPlaintext"}],
    ["on the metadata state table",{name:"r5_stranger",timing:"AFTER",event:"INSERT",tbl:"hybridHealthMetadataState",statement:"SET NEW.complete = 1"}],
    ["carrying a shadow-model name on another table",{...ai,tbl:"hybridHealthMetadata"}],
    ["carrying the accepted name on a table outside the model",{...release,tbl:"r5_copy"}],
  ];
  it.each(strangers)("refuses a trigger that nobody authorized, %s",async(_label,row)=>{
    await expect(inspectHybridHealthSchema(database([release,...hybrid,row],true))).rejects.toThrow(refused);
  });
  const drifted:[string,TriggerRow][]=[
    ["hh_metadata_ad",{...ad,statement:"DELETE FROM hybridHealthMetadata WHERE id=NEW.id"}],
    ["hh_metadata_au",{...au,statement:au.statement.replace("OLD.id<>NEW.id","OLD.id!=NEW.id")}],
    ["hh_metadata_ai",{...ai,statement:ai.statement.replace("<> ''","<> ' '")}],
    ["hh_metadata_ad with another timing",{...ad,timing:"BEFORE"}],
    ["hh_metadata_ai on the metadata table",{...ai,tbl:"hybridHealthMetadata"}],
  ];
  it.each(drifted)("still refuses a drifted definition: %s",async(_label,row)=>{
    const others=hybrid.filter(candidate=>candidate.name!==row.name);
    await expect(inspectHybridHealthSchema(database([release,...others,row],true))).rejects.toThrow(refused);
  });
  it("never lets the migration trigger stand in for a missing shadow-model trigger",async()=>{
    for(const missing of hybrid){
      const rest=hybrid.filter(row=>row!==missing);
      await expect(inspectHybridHealthSchema(database([release,...rest],true))).rejects.toThrow("Initialized metadata trigger missing");
    }
    // A checkpoint without any of the three is a broken installation, never an empty one.
    await expect(inspectHybridHealthSchema(database([release],true))).rejects.toThrow("Initialized metadata trigger missing");
  });
});
