import { describe,it,expect } from "vitest";
import { databaseIdentityFingerprint } from "../../scripts/lib/databaseIdentity.mjs";
import { normalizeTriggerSql } from "../../scripts/lib/hybridHealthMetadata.mjs";
import { parseOperatorOptions } from "../../scripts/hybrid-health-metadata-operator-core";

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
