import { undoPackageMerge, previewPackageMerge, executePackageMerge, MERGE_CONFIRMATION, UNDO_CONFIRMATION } from "./packageMergeService";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import AdmZip from "adm-zip";
import { packageMergeAuditLogs, packageMergeRecords, packageMergeSourceSnapshots, packageMergeTransferGrants, packageUpgrades, adminGiftEntitlements, episodePurchases, episodes, novels, orderItems, orders, payments, purchases, walletAccounts, walletTransactions } from "../../drizzle/schema";
import { sha256Text } from "./packageMerge.domain";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { getTestDb, requireTestDb } from "../test-helpers/testDb";
import { createTestOrder, createTestOrderItem, createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import { previewAdminGiftWalletAdjustment, executeAdminGiftWalletAdjustment } from "./adminGiftWalletAdjustmentService";
import { canReadEpisode } from "./readerService";
import { getEpisodeDownloadUrl } from "./fileService";
import { approvePayment, createOrderFromCart, quoteCartPricing } from "./orderService";
import { buildThaiNovelExportPreview, buildThaiNovelZipExport } from "./novelExport.service";

const caller = (id: number, role: "admin" | "user" = "user") => appRouter.createCaller({
  user: { id, role, openId: "pm-" + id, name: "Local fixture", loginMethod: "test" },
  req: { protocol: "https", headers: {} }, res: {},
} as TrpcContext);

async function fixture() {
  const db = getTestDb();
  const tag = uniqueTestTag("pm-owner");
  const adminId = (await createTestUser({role:"admin"})).id;
  const [buyer, wallet, gift, both, targetOnly, outsider] = await Promise.all(
    Array.from({length:6}, async () => (await createTestUser()).id)
  );
  const [{insertId: novelId}] = await db.insert(novels).values({
    authorUserId:adminId, title:tag, slug:tag, author:"Local author", publicationStatus:"published", storyStatus:"ongoing"
  });
  const content = Array.from({length:50}, (_,i) => "บทที่ " + (451+i) + " การทดสอบ\nเนื้อหาสำหรับการทดสอบ " + (451+i)).join("\n\n");
  async function makePack(episodeNumber:string,price:string) {
    const [{insertId}] = await db.insert(episodes).values({
      novelId, episodeNumber, title:episodeNumber, saleMode:"package", isPublished:true,
      isFree:false, price, contentFormat:"plain_text", content
    });
    return insertId;
  }
  const source = await makePack("9451 - 9500","9999.00");
  const target = await makePack("451 - 500","30.00");
  const orderIds:number[] = [];
  for (const [userId,episodeId] of [[buyer,source],[both,source],[both,target],[targetOnly,target]]) {
    const order = await createTestOrder(userId,{subtotal:"30.00",totalAmount:"30.00"});
    orderIds.push(order.id);
    await createTestOrderItem({orderId:order.id,novelId,episodeId,unitPrice:"30.00",discountAmount:"0.00",finalPrice:"30.00"});
    await db.update(orders).set({status:"approved",paymentStatus:"approved"}).where(eq(orders.id,order.id));
    await db.insert(payments).values({orderId:order.id,status:"approved",ocrConfidence:100,ocrDecision:"auto_approved",approvalSource:"manual"});
    await db.insert(purchases).values({userId,episodeId,novelId,orderId:order.id});
  }
  const [{insertId:walletTransactionId}] = await db.insert(walletTransactions).values({
    userId:wallet, type:"debit",amount:"30.00",balanceBefore:"100.00",balanceAfter:"70.00",referenceType:"episode_purchase",referenceId:source
  });
  await db.insert(episodePurchases).values({userId:wallet,novelId,episodeId:source,pricePaid:"30.00",walletTransactionId});
  await db.insert(adminGiftEntitlements).values({userId:gift,novelId,episodeId:source,actorAdminId:adminId,reason:"Local fixture",idempotencyKey:tag});
  const admin = caller(adminId,"admin");
  const day = (delta:number) => new Date(Date.now()+delta*86400000).toISOString().slice(0,10);
  const financialState = async () => {
    const report = await admin.admin.authorSales.authors({startDate:day(-1),endDate:day(1)});
    const author = report.authors.find(a=>a.authorUserId===adminId);
    expect(author).toBeDefined();
    return {
      sales:author?.salesBreakdown,
      orders:await db.select().from(orders).where(inArray(orders.id,orderIds)).orderBy(orders.id),
      items:await db.select().from(orderItems).where(eq(orderItems.novelId,novelId)).orderBy(orderItems.id),
      payments:await db.select().from(payments).where(inArray(payments.orderId,orderIds)).orderBy(payments.id),
      purchases:await db.select().from(purchases).where(eq(purchases.novelId,novelId)).orderBy(purchases.id),
      wallet:await db.select().from(episodePurchases).where(eq(episodePurchases.novelId,novelId)),
      transactions:await db.select().from(walletTransactions).where(eq(walletTransactions.userId,wallet)),
      gifts:await db.select().from(adminGiftEntitlements).where(eq(adminGiftEntitlements.novelId,novelId))
    };
  };
  const selection = {novelId,saleMode:"package" as const};
  return { db, adminId, admin, buyer, wallet, gift, both, targetOnly, outsider, source, target, novelId, selection, content, financialState };
}

const serviceAs = (actorId:number)=>({
  preview: (input:Parameters<typeof previewPackageMerge>[0])=>previewPackageMerge(input,actorId),
  execute: (input:Parameters<typeof executePackageMerge>[0])=>executePackageMerge(input,actorId),
  undo: (input:Parameters<typeof undoPackageMerge>[0])=>undoPackageMerge(input,actorId),
});

describe("Package merge, buyer and sales acceptance",()=>{
  beforeAll(async()=>{ await requireTestDb(); });
  it("reproduces a renamed pack collision even for a single selected target", async()=>{
    const {selection,target,buyer,source,financialState} = await fixture();
    expect(await canReadEpisode(buyer,source)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect((await financialState()).sales).toMatchObject({gross:15000,net:15000});
    const selected = {...selection,episodeIds:[target]};
    expect((await buildThaiNovelExportPreview(selected)).validationError?.message).toContain("451");
    await expect(buildThaiNovelZipExport(selected)).rejects.toMatchObject({code:"EXPORT_INVALID_EPISODE_IDENTITY"});
  });

  it.each(["source","target"] as const)("refuses to archive during a pending %s order for an affected buyer", async side=>{
    const {buyer,novelId,source,target,adminId,financialState} = await fixture();
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const plan=await previewPackageMerge(pair,adminId);
    expect(plan.canMerge).toBe(true);
    expect(plan.ownership).toMatchObject({source:{orders:2,wallet:1,gifts:1,totalOwners:4},target:{orders:2,totalOwners:2},overlap:1,newRights:3});
    const order=await createTestOrder(buyer,{subtotal:"30.00",totalAmount:"30.00"});
    await createTestOrderItem({orderId:order.id,novelId,episodeId:side==="source"?source:target,unitPrice:"30.00",discountAmount:"0.00",finalPrice:"30.00"});
    const before=await financialState();
    const changed=await previewPackageMerge(pair,adminId);
    expect(changed.blockers.map(b=>b.code)).toContain("PENDING_ORDERS");
    await expect(executePackageMerge({...pair,confirmation:MERGE_CONFIRMATION,fingerprint:plan.fingerprint!,reason:"Pending payment test"},adminId)).rejects.toThrow();
    expect(await financialState()).toEqual(before);
    expect(await canReadEpisode(buyer,source)).toBe(true);
  });

  it("inherits only the correct rights, blocks duplicate checkout and preserves all sales through undo",async()=>{
    const { db, adminId, admin, buyer, wallet, gift, both, targetOnly, outsider, source, target, novelId, selection, content, financialState } = await fixture();
    const original = await financialState();
    const pair = { novelId, sourceEpisodeId:source, targetEpisodeId:target };
    const api = serviceAs(adminId);
    const preview = await api.preview(pair);
    const command = {...pair,confirmation:MERGE_CONFIRMATION,reason:"Local test of renamed duplicate",fingerprint:preview.fingerprint!};
    await expect(serviceAs(outsider).execute(command)).rejects.toMatchObject({code:"ACTOR_NOT_ADMIN"});
    const result = await api.execute(command);
    for(const id of [buyer,wallet,gift,both,targetOnly]){
      expect(await canReadEpisode(id,target)).toBe(true);
      expect(await canReadEpisode(id,source)).toBe(false);
      const toc = await caller(id).novels.episodes({novelId});
      expect(toc.map(row=>row.id)).toEqual([target]);
      expect(toc[0].canRead).toBe(true);
    }
    for (const id of [buyer,wallet,gift]) {
      if(id!==buyer){
        const shelf = await caller(id).reader.myLibrary({novelId});
        expect(shelf.map(r=>r.episode.id)).toEqual([target]);
      }
      await expect(getEpisodeDownloadUrl(id,target)).resolves.toBe("");
      await expect(caller(id).cart.add({episodeId:target})).rejects.toThrow();
      await expect(quoteCartPricing(String(id),[{episodeId:target,price:"30.00"}])).rejects.toThrow();
    }
    for(const id of [buyer,both,targetOnly]){
      const books = await caller(id).myNovels.list();
      expect(books.flatMap(book=>book.episodes.map((ep:{id:number})=>ep.id))).toEqual([target]);
    }
    expect(await canReadEpisode(outsider,target)).toBe(false);
    await expect(getEpisodeDownloadUrl(outsider,target)).rejects.toThrow();
    await expect(caller(outsider).cart.add({episodeId:source})).rejects.toThrow();
    // IPE-PACK-MERGE-03 changed what a merge leaves behind. The source is no
    // longer retired as an unpublished row (isPublished: false) - the row is
    // REMOVED, every column of it is kept in a snapshot, and each source owner
    // who lacked the target holds one transfer right (never a purchase).
    expect(await db.select({ id: episodes.id }).from(episodes).where(eq(episodes.id, source))).toHaveLength(0);
    const [snapshot] = await db.select().from(packageMergeSourceSnapshots).where(eq(packageMergeSourceSnapshots.mergeRecordId, result.record.id));
    expect(snapshot).toMatchObject({
      sourceEpisodeId: source, novelId, sourceTitle: "9451 - 9500", sourceEpisodeNumber: "9451 - 9500",
      content, contentSha256: sha256Text(content), contentLength: content.length,
      restoreIsPublished: true, archivedByAdminId: adminId,
    });
    expect(JSON.parse(snapshot.metadataJson)).toMatchObject({ id: source, novelId, price: "9999.00", isFree: 0, isPublished: 1, saleMode: "package" });
    const granted = await db.select().from(packageMergeTransferGrants).where(eq(packageMergeTransferGrants.mergeRecordId, result.record.id));
    // 'both' already owns the target. There must be no duplicate grant.
    expect(granted.map(grant => grant.userId).sort((a, b) => a - b)).toEqual([buyer, wallet, gift].sort((a, b) => a - b));
    for (const grant of granted) expect(grant).toMatchObject({ novelId, sourceEpisodeId: source, targetEpisodeId: target });
    const previewZip = await buildThaiNovelExportPreview(selection);
    expect(previewZip.validationError).toBeNull();
    expect(previewZip.entries).toHaveLength(50);
    const zip = await buildThaiNovelZipExport(selection);
    const entries = new AdmZip(zip.content).getEntries();
    expect(entries).toHaveLength(50);
    expect(entries.map(e=>Number(e.getData().toString().match(/^บทที่ (\d+)/)?.[1])).sort((a,b)=>a-b))
      .toEqual(Array.from({length:50},(_,i)=>451+i));
    expect(await financialState()).toEqual(original);
    await api.undo({mergeRecordId:result.record.id,confirmation:UNDO_CONFIRMATION,reason:"Undo acceptance test"});
    // The row is back with its exact id, and only this merge's transfer rights are gone.
    expect(await db.select().from(episodes).where(eq(episodes.id, source))).toMatchObject([{ id: source, episodeNumber: "9451 - 9500", isPublished: true, content }]);
    expect(await db.select().from(packageMergeTransferGrants).where(eq(packageMergeTransferGrants.mergeRecordId, result.record.id))).toHaveLength(0);
    for (const id of [buyer,wallet,gift,both,targetOnly,outsider]) {
      expect(await canReadEpisode(id,source)).toBe([buyer,wallet,gift,both].includes(id));
      expect(await canReadEpisode(id,target)).toBe([targetOnly,both].includes(id));
    }
    expect(await financialState()).toEqual(original);
    expect((await buildThaiNovelExportPreview(selection)).validationError?.message).toContain("451");
  });

  it("refuses a stale audience and destructive edits, and applies simultaneous requests once",async()=>{
    const {db,adminId,admin,buyer,source,target,novelId,outsider,financialState}=await fixture();
    const pair = { novelId, sourceEpisodeId:source, targetEpisodeId:target };
    const api = serviceAs(adminId);
    const plan = await api.preview(pair);
    const confirm = (fingerprint:string) => api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Local review of stale rights",fingerprint});
    await db.insert(adminGiftEntitlements).values({userId:outsider,novelId,episodeId:source,actorAdminId:adminId,reason:"Changed after preview",idempotencyKey:uniqueTestTag("pm-late")});
    await expect(confirm(plan.fingerprint!)).rejects.toThrow();
    expect(await canReadEpisode(buyer,source)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    const before=await financialState();
    const next=await api.preview(pair);
    const results=await Promise.allSettled([confirm(next.fingerprint!),confirm(next.fingerprint!)]);
    expect(results.some(r=>r.status==="fulfilled")).toBe(true);
    expect(await canReadEpisode(outsider,target)).toBe(true);
    const active=await db.select().from(packageMergeRecords).where(and(eq(packageMergeRecords.sourceEpisodeId,source),eq(packageMergeRecords.status,"active")));
    expect(active).toHaveLength(1);
    const audit=await db.select().from(packageMergeAuditLogs).where(eq(packageMergeAuditLogs.mergeRecordId,active[0].id));
    expect(audit).toHaveLength(1);
    await expect(admin.admin.episodes.delete({episodeId:source})).rejects.toThrow();
    await expect(admin.admin.episodes.delete({episodeId:target})).rejects.toThrow();
    await expect(admin.admin.episodes.update({episodeId:source,isPublished:true})).rejects.toThrow();
    expect(await financialState()).toEqual(before);
  });

  it("does not authorize a reader outside the source audience or reuse a stale preview",async()=>{
    const {db,adminId,novelId,source,target,outsider,buyer,financialState} = await fixture();
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const api=serviceAs(adminId);
    const plan=await api.preview(pair);
    const command={...pair,confirmation:MERGE_CONFIRMATION,reason:"Local target audience change",fingerprint:plan.fingerprint!};
    await db.insert(adminGiftEntitlements).values({userId:outsider,novelId,episodeId:target,actorAdminId:adminId,reason:"After preview",idempotencyKey:uniqueTestTag("pm-target")});
    const before=await financialState();
    await expect(api.execute(command)).rejects.toMatchObject({code:"PREVIEW_STALE"});
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await canReadEpisode(outsider,source)).toBe(false);
    expect(await financialState()).toEqual(before);
  });
  it("preserves financial history through two independent merge and undo cycles",async()=>{
    const {db,adminId,buyer,wallet,gift,both,targetOnly,outsider,source,target,financialState,selection} = await fixture();
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const api=serviceAs(adminId);
    const before=await financialState();
    for (let i=0;i<2;i++){
      const plan=await api.preview(pair);
      const command={...pair,confirmation:MERGE_CONFIRMATION,reason:"Local cycle "+i,fingerprint:plan.fingerprint!};
      const result=await api.execute(command);
      expect(result.alreadyMerged).toBe(false);
      expect((await api.execute(command)).alreadyMerged).toBe(true);
      for(const id of [buyer,wallet,gift,both,targetOnly]){
        expect(await canReadEpisode(id,target)).toBe(true);
        expect(await canReadEpisode(id,source)).toBe(false);
      }
      expect(await canReadEpisode(outsider,target)).toBe(false);
      expect((await buildThaiNovelExportPreview(selection)).entries).toHaveLength(50);
      expect(await financialState()).toEqual(before);
      await api.undo({mergeRecordId:result.record.id,confirmation:UNDO_CONFIRMATION,reason:"Undo local cycle "+i});
      const events=await db.select().from(packageMergeAuditLogs).where(eq(packageMergeAuditLogs.mergeRecordId,result.record.id)).orderBy(packageMergeAuditLogs.id);
      expect(events.map(e=>[e.action,e.actorAdminId])).toEqual([["merged",adminId],["undone",adminId]]);
      expect(await canReadEpisode(buyer,source)).toBe(true);
      expect(await canReadEpisode(buyer,target)).toBe(false);
      expect(await canReadEpisode(both,target)).toBe(true);
      expect(await financialState()).toEqual(before);
    }
  });

  it("requires an admin, valid confirmation and explicit audit reason via tRPC",async()=>{
    const {admin,buyer,source,target,novelId,financialState}=await fixture();
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const api=admin.admin.packageMerge;
    const user=caller(buyer).admin.packageMerge;
    const before=await financialState();
    const preview=await api.preview(pair);
    const request={...pair,confirmation:MERGE_CONFIRMATION as "MERGE_PACKAGE",fingerprint:preview.fingerprint!,reason:"Verified duplicate"};
    await expect(user.preview(pair)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(user.execute(request)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(user.history({novelId})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(api.execute({...request,reason:"  "})).rejects.toMatchObject({code:"BAD_REQUEST"});
    await expect(api.execute({...request,confirmation:"invalid" as "MERGE_PACKAGE"})).rejects.toMatchObject({code:"BAD_REQUEST"});
    const {record}=await api.execute(request);
    const undo={mergeRecordId:record.id,confirmation:UNDO_CONFIRMATION as "UNDO_PACKAGE_MERGE",reason:"Test rollback"};
    await expect(user.undo(undo)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await canReadEpisode(buyer,target)).toBe(true);
    await api.undo(undo);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await financialState()).toEqual(before);
  });

  it.each(["source","target"] as const)("blocks an open upgrade quote on %s and ignores an expired one",async side=>{
    const {db,adminId,buyer,novelId,source,target} = await fixture();
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const [{insertId}] = await db.insert(packageUpgrades).values({
      userId:buyer,novelId,packageEpisodeId:side==="source"?source:target,idempotencyKey:uniqueTestTag("pm-quote"),
      packagePriceSnapshot:"30.00",creditAmountSnapshot:"5.00",payableAmountSnapshot:"25.00",
      status:"quoted",quoteExpiresAt:new Date(Date.now()+60000)
    });
    expect((await previewPackageMerge(pair,adminId)).blockers.map(b=>b.code)).toContain("PENDING_UPGRADES");
    await db.update(packageUpgrades).set({status:"expired"}).where(eq(packageUpgrades.id,insertId));
    expect((await previewPackageMerge(pair,adminId)).canMerge).toBe(true);
  });
  it("does not let a delayed retry undo an admin's rollback even with matching timestamps",async()=>{
    const {db,adminId,source,target} = await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const [{updatedAt}] = await db.select({updatedAt:episodes.updatedAt}).from(episodes).where(eq(episodes.id,source));
    const plan=await api.preview(pair);
    const command={...pair,confirmation:MERGE_CONFIRMATION,fingerprint:plan.fingerprint!,reason:"Test delayed request"};
    const {record}=await api.execute(command);
    await api.undo({mergeRecordId:record.id,reason:"Rollback test",confirmation:UNDO_CONFIRMATION});
    // MySQL TIMESTAMP has second precision. Reproduce two writes during that same second.
    await db.update(episodes).set({updatedAt}).where(eq(episodes.id,source));
    await expect(api.execute(command)).rejects.toMatchObject({code:"PREVIEW_STALE"});
  });

  // A checkout can establish its REPEATABLE READ snapshot while an admin
  // is still reviewing the merge. Hold it open across a real second
  // transaction so both orders of events are deterministic, without sleeps.
  it.each(["source","target"] as const)("rechecks %s at checkout after a merge commits across an open snapshot", async side => {
    const {db,adminId,source,target,novelId,buyer,outsider,financialState}=await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const plan=await api.preview(pair);
    const before=await financialState();
    const episodeId=side==="source"?source:target;
    const id=side==="source"?outsider:buyer;
    const checkout=db.transaction(async tx=>{
      const [seen]=await tx.select({published:episodes.isPublished}).from(episodes).where(eq(episodes.id,episodeId));
      expect(seen.published).toBe(true);
      await api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Concurrent checkout",fingerprint:plan.fingerprint!});
      return createOrderFromCart(String(id),[{episodeId,novelId,price:side==="source"?"9999.00":"30.00"}],undefined,undefined,undefined,tx);
    });
    await expect(checkout).rejects.toThrow(side==="source"?/no longer available/:/already been purchased/);
    expect(await canReadEpisode(buyer,target)).toBe(true);
    expect(await canReadEpisode(outsider,target)).toBe(false);
    expect(await financialState()).toEqual(before);
  });

  it("refuses merge when a real checkout commits first and leaves its pending payment intact", async()=>{
    const {db,adminId,source,target,novelId,buyer,financialState}=await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const plan=await api.preview(pair);
    const order=await db.transaction(tx=>createOrderFromCart(String(buyer),[{episodeId:target,novelId,price:"30.00"}],undefined,undefined,undefined,tx));
    expect(order.status).toBe("pending");
    const before=await financialState();
    await expect(api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Checkout committed first",fingerprint:plan.fingerprint!})).rejects.toMatchObject({code:"PENDING_ORDERS"});
    const [payment]=await db.select().from(payments).where(eq(payments.orderId,order.id));
    expect(payment.status).toBe("pending");
    expect(await canReadEpisode(buyer,source)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await financialState()).toEqual(before);
  });


  it("preserves a new target purchase paid between merge and undo, including the author's sales", async()=>{
    const {db,adminId,source,target,novelId,outsider,buyer,financialState}=await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const plan=await api.preview(pair);
    const {record}=await api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Test later sale",fingerprint:plan.fingerprint!});
    const order=await db.transaction(tx=>createOrderFromCart(String(outsider),[{episodeId:target,novelId,price:"30.00"}],undefined,undefined,undefined,tx));
    const [payment]=await db.select().from(payments).where(eq(payments.orderId,order.id));
    await approvePayment(payment.id,String(adminId));
    const paid=await financialState();
    expect(paid.sales).toMatchObject({gross:18000,net:18000});
    expect(paid.purchases.filter(p=>p.userId===outsider)).toMatchObject([{episodeId:target,orderId:order.id}]);
    expect(await canReadEpisode(outsider,target)).toBe(true);
    await api.undo({mergeRecordId:record.id,confirmation:UNDO_CONFIRMATION,reason:"Undo after sale"});
    expect(await canReadEpisode(outsider,target)).toBe(true);
    expect(await canReadEpisode(outsider,source)).toBe(false);
    expect(await canReadEpisode(buyer,source)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await financialState()).toEqual(paid);
  });


  it("rejects an inherited package left in a cart and debits a new buyer only once across undo", async()=>{
    const {db,adminId,source,target,buyer,outsider,financialState}=await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    for (const userId of [buyer,outsider]) {
      await db.insert(walletAccounts).values({userId,balance:"100.00",totalTopupApproved:"100.00"});
      await caller(userId).cart.add({episodeId:target});
    }
    const balances=async()=>db.select({user:walletAccounts.userId,balance:walletAccounts.balance,spent:walletAccounts.totalSpent})
      .from(walletAccounts).where(inArray(walletAccounts.userId,[buyer,outsider])).orderBy(walletAccounts.userId);
    const debits=async()=>db.select().from(walletTransactions).where(inArray(walletTransactions.userId,[buyer,outsider]));
    const plan=await api.preview(pair);
    const original=await financialState();
    const initial=await balances();
    const {record}=await api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Existing carts",fingerprint:plan.fingerprint!});
    await expect(caller(buyer).checkout.walletCheckout({})).rejects.toThrow();
    await expect(caller(buyer).checkout.create({})).rejects.toThrow();
    expect(await balances()).toEqual(initial);
    expect(await debits()).toHaveLength(0);
    expect(await financialState()).toEqual(original);
    const paid=await caller(outsider).checkout.walletCheckout({});
    expect(paid.success).toBe(true);
    await expect(caller(outsider).checkout.walletCheckout({})).rejects.toThrow();
    const after=await balances();
    expect(after.find(r=>r.user===buyer)?.balance).toBe("100.00");
    expect(after.find(r=>r.user===outsider)?.balance).toBe("70.00");
    expect(await debits()).toMatchObject([{userId:outsider,amount:"30.00",type:"debit"}]);
    const sales=await financialState();
    expect(sales.sales).toMatchObject({gross:18000,net:18000});
    await api.undo({mergeRecordId:record.id,confirmation:UNDO_CONFIRMATION,reason:"Undo after wallet checkout"});
    expect(await canReadEpisode(outsider,target)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await balances()).toEqual(after);
    expect(await financialState()).toEqual(sales);
  });


  it.each(["source","target"] as const)("serializes simultaneous %s checkout and merge without double entitlement",async side=>{
    const {db,adminId,source,target,novelId,buyer,outsider,financialState}=await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const plan=await api.preview(pair);
    const before=await financialState();
    const id=side==="source"?outsider:buyer;
    const item={novelId,episodeId:side==="source"?source:target,price:side==="source"?"9999.00":"30.00"};
    const [merge,checkout]=await Promise.allSettled([
      api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Parallel order and merge",fingerprint:plan.fingerprint!}),
      db.transaction(tx=>createOrderFromCart(String(id),[item],undefined,undefined,undefined,tx))
    ]);
    expect([merge,checkout].filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const pending=await db.select({orderId:orders.id}).from(orders).innerJoin(orderItems,eq(orderItems.orderId,orders.id))
      .where(and(eq(orders.status,"pending"),eq(orderItems.novelId,novelId)));
    const links=await db.select().from(packageMergeRecords).where(eq(packageMergeRecords.novelId,novelId));
    if(merge.status==="fulfilled"){
      expect(pending).toHaveLength(0);
      expect(links).toHaveLength(1);
      expect(await financialState()).toEqual(before);
    }else{
      expect(links).toHaveLength(0);
      expect(pending).toHaveLength(1);
      expect((await financialState()).sales).toEqual(before.sales);
    }
    expect(await canReadEpisode(buyer,target)).toBe(merge.status==="fulfilled");
    expect(await canReadEpisode(buyer,source)).toBe(merge.status!=="fulfilled");
    expect(await canReadEpisode(outsider,target)).toBe(false);
  });


  it("allows correcting the replacement text but never dropping paid chapters after a merge",async()=>{
    const {db,admin,adminId,source,target,buyer,content,financialState}=await fixture();
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const api=serviceAs(adminId);
    const plan=await api.preview(pair);
    const original=await financialState();
    await api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Preserve chapter coverage",fingerprint:plan.fingerprint!});
    const update=(text:string)=>admin.admin.episodes.update({episodeId:target,saleMode:"package",episodeNumber:"451 - 500",content:text});
    const corrected=content+"\nAdditional corrected text";
    await update(corrected);
    for(const text of ["",content.split("\n\n").slice(1).join("\n\n"),content.slice(0,content.lastIndexOf("\n"))]){
      await expect(update(text)).rejects.toMatchObject({code:"CONFLICT"});
    }
    const [after]=await db.select({content:episodes.content}).from(episodes).where(eq(episodes.id,target));
    expect(after.content).toBe(corrected);
    expect(await canReadEpisode(buyer,target)).toBe(true);
    expect(await financialState()).toEqual(original);
  });


  it("PM03 receipt continuity across archive and Undo for both payment methods", async () => {
    const { db, adminId, source, target, wallet, buyer, outsider, financialState } = await fixture();
    const { readOwnedChapterReceipts, readOwnedChapterWalletReceipts,
      readOwnedOrderReceipts, listOwnedChapterPurchases } = await import("./purchaseHistory");
    const api = serviceAs(adminId);
    const before = await financialState();
    const order = before.purchases.find(p => p.userId === buyer)!.orderId!;
    const paid = before.wallet.find(p => p.userId === wallet)!;
    const receipts = async () => ({
      order: (await readOwnedOrderReceipts(db, buyer, [order])).get(order),
      purchase: (await readOwnedChapterReceipts(db, wallet, [paid.id])).get(paid.id),
      payment: (await readOwnedChapterWalletReceipts(db, wallet, [paid.walletTransactionId!])).get(paid.walletTransactionId!),
      list: (await listOwnedChapterPurchases(db, wallet, {limit: 5})).items,
    });
    const original = await receipts();
    for (const receipt of [original.order, original.purchase, original.payment, original.list[0]]) {
      expect(receipt?.episodeTitle).toBeTruthy();
      expect(receipt?.episodeNumber).toBeTruthy();
    }
    const pair = { sourceEpisodeId: source, targetEpisodeId: target };
    const plan = await api.preview(pair);
    const { record } = await api.execute({ ...pair, confirmation: MERGE_CONFIRMATION,
      reason: "Preserve original receipts", fingerprint: plan.fingerprint! });
    const transferred = await receipts();
    expect(transferred.order).toEqual(original.order);
    const redirected = { ...original.purchase, readEpisodeId: target, canOpenReader: true };
    expect(transferred.purchase).toEqual(redirected);
    expect(transferred.payment).toEqual(redirected);
    expect(transferred.list).toEqual([redirected]);
    expect((await readOwnedOrderReceipts(db, outsider, [order])).size).toBe(0);
    expect((await readOwnedChapterWalletReceipts(db, outsider, [paid.walletTransactionId!])).size).toBe(0);
    expect((await readOwnedChapterReceipts(db, outsider, [paid.id])).size).toBe(0);
    await api.undo({ mergeRecordId: record.id, confirmation: UNDO_CONFIRMATION, reason: "Restore receipts" });
    expect(await receipts()).toEqual(original);
    expect(await financialState()).toEqual(before);
  });

  it("keeps the receipt identity, redirects reading and skips duplicate novel gifts until undo", async()=>{
    const {buyer,adminId,novelId,source,target,financialState}=await fixture();
    const api=serviceAs(adminId);
    const pair={sourceEpisodeId:source,targetEpisodeId:target};
    const before=await financialState();
    const orderId=before.purchases.find(p=>p.userId===buyer)!.orderId!;
    const receipt=async()=> (await caller(buyer).orders.detail({orderId})).items[0];
    const gift={action:"NOVEL_GIFT" as const,targetUserId:buyer,novelId};
    const plan=await api.preview(pair);
    const {record}=await api.execute({...pair,confirmation:MERGE_CONFIRMATION,reason:"Receipt read link",fingerprint:plan.fingerprint!});
    expect(await receipt()).toMatchObject({episodeId:source,episode:{id:source},readEpisodeId:target});
    expect(await previewAdminGiftWalletAdjustment(gift)).toMatchObject({grantableCount:0,skippedCount:1});
    const grant=await executeAdminGiftWalletAdjustment({...gift,actorAdminId:adminId,reason:"Do not duplicate derived rights",idempotencyKey:uniqueTestTag("pm-grant"),confirmation:"CONFIRM USER "+buyer+" NOVEL "+novelId});
    expect(grant).toMatchObject({grantedEpisodeIds:[]});
    expect(await financialState()).toEqual(before);
    await api.undo({mergeRecordId:record.id,confirmation:UNDO_CONFIRMATION,reason:"Reopen source link"});
    expect(await receipt()).toMatchObject({episodeId:source,episode:{id:source},readEpisodeId:source});
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await previewAdminGiftWalletAdjustment(gift)).toMatchObject({grantableCount:1,skippedCount:1});
    expect(await financialState()).toEqual(before);
  });

});

describe("Legacy package coverage and purchase history", () => {
  it.each(["expanded", "renumbered", "same", "shiftedExpansion"] as const)(
    "checks %s coverage in the router, preserves sales and restores all original rights",
    async mode => {
      const {db, admin, buyer, wallet, gift, both, targetOnly, outsider, source, target, content, financialState} = await fixture();
      const expands = mode === "expanded" || mode === "shiftedExpansion";
      const oldBody = mode === "shiftedExpansion"
        ? content.split("\n\n").slice(1, 36).join("\n\n").replace(/^บทที่ (\d+)/gm, (_, n) => "บทที่ " + (Number(n) - 1))
        : expands ? content.split("\n\n").slice(0, 35).join("\n\n")
        : mode === "renumbered" ? content.replace(/^บทที่ (\d+)/gm, (_, n) => "บทที่ " + (Number(n) + 9000))
        : content.replace("เนื้อหาสำหรับการทดสอบ 451", "เนื้อหาฉบับก่อนเกลา 451");
      const label = expands ? "451 - 485" : mode === "same" ? "x451 - x500" : "9451 - 9500";
      await db.update(episodes).set({episodeNumber: label, title:"ฉบับเก่า", content:oldBody}).where(eq(episodes.id, source));
      const api = admin.admin.packageMerge;
      const pair = { sourceEpisodeId:source, targetEpisodeId:target };
      const before = await financialState();
      const plan = await api.preview(pair);
      expect(plan.blockers).toEqual([]);
      expect(plan.coverage).toMatchObject({
        mode: mode === "shiftedExpansion" ? "renumbered" : mode, missing: [], requiresExpansionConfirmation: expands,
        requiresContentConfirmation: mode === "same",
      });
      expect(plan.coverage?.matches).toHaveLength(expands ? 35 : 50);
      expect(plan.coverage?.extra).toHaveLength(expands ? 15 : 0);
      if (mode === "shiftedExpansion") {
        expect(plan.coverage?.matches[0]).toEqual({source:"451",target:"452",bodyEqual:true});
        expect(plan.coverage?.extra).toContain("451");
      }
      const request = { ...pair, confirmation: MERGE_CONFIRMATION as "MERGE_PACKAGE",
        reason:"ตรวจสอบสิทธิ์ผู้ซื้อแพ็กเดิม", fingerprint:plan.fingerprint! };
      if (mode !== "renumbered") {
        await expect(api.execute(request)).rejects.toThrow();
        await expect(api.execute({...request,confirmContentChange:expands,confirmExpansion:mode === "same"})).rejects.toThrow();
        expect(await canReadEpisode(buyer,source)).toBe(true);
        expect(await canReadEpisode(buyer,target)).toBe(false);
      }
      const {record} = await api.execute({...request,confirmExpansion:expands,confirmContentChange:mode === "same"});
      for (const uid of [buyer,wallet,gift,both,targetOnly]) {
        expect(await canReadEpisode(uid,target)).toBe(true);
        expect(await canReadEpisode(uid,source)).toBe(false);
      }
      expect(await canReadEpisode(outsider,target)).toBe(false);
      await expect(caller(buyer).cart.add({episodeId:target})).rejects.toThrow();
      expect(await financialState()).toEqual(before);
      await api.undo({mergeRecordId:record.id,confirmation:"UNDO_PACKAGE_MERGE",reason:"คืนสิทธิ์เดิมหลังตรวจสอบ"});
      for (const uid of [buyer,wallet,gift,both,targetOnly,outsider]) {
        expect(await canReadEpisode(uid,source)).toBe([buyer,wallet,gift,both].includes(uid));
        expect(await canReadEpisode(uid,target)).toBe([both,targetOnly].includes(uid));
      }
      const [restored] = await db.select().from(episodes).where(eq(episodes.id,source));
      expect(restored).toMatchObject({isPublished:true,episodeNumber:label,title:"ฉบับเก่า",content:oldBody});
      expect(await financialState()).toEqual(before);
    },
  );

  it("rejects a stale expansion even with every acknowledgement when a paid body disappears", async () => {
    const {db,admin,buyer,source,target,content,financialState} = await fixture();
    const api = admin.admin.packageMerge;
    const pair = {sourceEpisodeId:source,targetEpisodeId:target};
    const before = await financialState();
    await db.update(episodes).set({content:content.split("\n\n").slice(0,35).join("\n\n")}).where(eq(episodes.id,source));
    const plan = await api.preview(pair);
    expect(plan.canMerge).toBe(true);
    await db.update(episodes).set({content:content.replace("เนื้อหาสำหรับการทดสอบ 462","บทอื่นแทนที่")}).where(eq(episodes.id,target));
    const changed = await api.preview(pair);
    expect(changed.canMerge).toBe(false);
    await expect(api.execute({...pair,confirmation:"MERGE_PACKAGE",fingerprint:plan.fingerprint!,
      reason:"ใบยืนยันเดิมต้องใช้ไม่ได้",confirmExpansion:true,confirmContentChange:true})).rejects.toThrow();
    expect(await canReadEpisode(buyer,source)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    expect(await financialState()).toEqual(before);
  });

  it("keeps an out-of-range hash marker inside identical prose without losing the original text", async () => {
    const {db,admin,source,target,buyer,outsider,financialState,content} = await fixture();
    const withMarker = content.replace("บทที่ 474", "#26\nข้อความต่อจากบทเดิม\n\nบทที่ 474");
    const pair = {sourceEpisodeId:source,targetEpisodeId:target};
    const api = admin.admin.packageMerge;
    const before = await financialState();
    await db.update(episodes).set({content:withMarker}).where(inArray(episodes.id,[source,target]));
    const preview = await api.preview(pair);
    expect(preview.blockers).toEqual([]);
    expect(preview.comparison?.headingCount).toEqual({source:50,target:50});
    expect(preview.coverage?.matches).toHaveLength(50);
    expect(preview.warnings.map(w => w.code)).toContain("INLINE_HASH_MARKER");
    const {record} = await api.execute({...pair, fingerprint:preview.fingerprint!, confirmation:"MERGE_PACKAGE",
      reason:"Checked identical text and all 50 numbered chapters"});
    expect(await canReadEpisode(buyer,target)).toBe(true);
    expect(await canReadEpisode(outsider,target)).toBe(false);
    // IPE-PACK-MERGE-03: only the target keeps live text; the source's text,
    // marker included, is kept byte for byte in its snapshot.
    const stored = await db.select({content:episodes.content}).from(episodes).where(inArray(episodes.id,[source,target]));
    expect(stored.map(s => s.content)).toEqual([withMarker]);
    const [snapshot] = await db.select({content:packageMergeSourceSnapshots.content}).from(packageMergeSourceSnapshots)
      .where(eq(packageMergeSourceSnapshots.mergeRecordId,record.id));
    expect(snapshot.content).toBe(withMarker);
    await api.undo({mergeRecordId:record.id,confirmation:"UNDO_PACKAGE_MERGE",reason:"Restore duplicate to test adjacent anomalies"});
    expect(await canReadEpisode(buyer,source)).toBe(true);
    expect(await canReadEpisode(buyer,target)).toBe(false);
    await db.update(episodes).set({content:withMarker + "different"}).where(eq(episodes.id,target));
    expect((await api.preview(pair)).canMerge).toBe(false);
    for (const bad of [
      withMarker.replace("#26", "#473"),
      withMarker.replace("#26", "บทที่ 26"),
      withMarker.replace("บทที่ 474", "บทที่ 475"),
      withMarker.replace("บทที่ 474", "ไม่มีบทนี้"),
    ]) {
      await db.update(episodes).set({content:bad}).where(inArray(episodes.id,[source,target]));
      expect((await api.preview(pair)).canMerge).toBe(false);
    }
    expect(await financialState()).toEqual(before);
  });
});
