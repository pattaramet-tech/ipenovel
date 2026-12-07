import fs from "node:fs";
import path from "node:path";
import {describe,it,expect} from "vitest";
const root=path.resolve(import.meta.dirname,"..");
const read=(p:string)=>fs.readFileSync(path.join(root,p),"utf8");
describe("earnings transaction wiring",()=>{
  it("captures the four new approved order paths only after existing finalization",()=>{
    for(const [file,anchor,call] of [
      ["services/orderService.ts","await finalizeOrderCompletion(order.id, order.userId, tx);","await recordOrderEarnings(tx,order.id);"],
      ["routers.ts","await orderService.finalizeOrderCompletion(newOrder.id, ctx.user.id, tx);","await recordOrderEarnings(tx,newOrder.id);"],
      ["services/slipSubmissionService.ts","await orderService.finalizeOrderCompletion(order.id, input.userId, tx);","await recordOrderEarnings(tx,order.id);"],
      ["services/packageUpgradeService.ts","await finalizeOrderCompletion(order.id, userId, tx);","await recordOrderEarnings(tx,order.id);"],
    ]){const s=read(file);expect(s).toContain(anchor);expect(s.indexOf(call)).toBeGreaterThan(s.indexOf(anchor));}
  });
  it("captures after direct wallet debit and entitlement; no topup or repair producer",()=>{
    const s=read("services/episodePurchaseService.ts");
    expect(s.indexOf("await recordChapterEarnings(tx,episodePurchaseId);")).toBeGreaterThan(s.indexOf("await tx.insert(episodePurchases)"));
    expect(read("db.ts")).not.toContain("recordOrderEarnings(");
    expect(read("services/authorEarningsLedger.ts")).not.toMatch(/\.(update|delete)\(authorEarningsLedger\)/);
  });
});
