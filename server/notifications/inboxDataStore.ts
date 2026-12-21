import { readWishlistUpdates, wishlistSummary } from "./wishlistSummary";
import { and, count, desc, eq, isNull, lt, lte } from "drizzle-orm";
import { notificationBulkOperations as ops, notificationEvents as events,
  notificationPreferences as prefs, notificationRecipients as recipients,
  notificationSequence as sequence } from "./tables";
import { assertAccountMergeClassifiedMutationAllowed } from "../db";
import type { InboxQuery, InboxView, NotificationApiStore } from "./api";
import type { InboxBulkTransaction, PersistedBulkOperation } from "./bulkOperations";
import { NOTIFICATION_KINDS } from "@shared/notificationKindCatalog";
import type { NotificationKind } from "./contract";
import { chapterReceiptSummary, orderReceiptSummary, readOwnedChapterReceipts, readOwnedOrderReceipts, receiptActionForSource } from "../services/purchaseHistory";

/**
 * SQL store is intentionally not registered with appRouter until the
 * additive migration, PAT-5 auth integration and DB rollback gate qualify.
 * The DB instance is injected, so importing this module never connects.
 */
const labels:Record<NotificationKind,{title:string;summary:string;category:InboxView["category"]}>={
  wallet_topup_approved:{title:"เติมเงินสำเร็จ",summary:"คำขอเติมเงินของคุณได้รับอนุมัติ",category:"finance"},
  wallet_topup_rejected:{title:"เติมเงินไม่ผ่าน",summary:"ตรวจสอบรายละเอียดในประวัติกระเป๋าเงิน",category:"finance"},
  order_completed:{title:"คำสั่งซื้อสำเร็จ",summary:"บันทึกคำสั่งซื้อของคุณเรียบร้อย",category:"finance"},
  episode_wallet_purchased:{title:"ซื้อตอนสำเร็จ",summary:"สิทธิ์อ่านถูกบันทึกแล้ว",category:"finance"},
  novel_published:{title:"นิยายเรื่องใหม่",summary:"มีนิยายเรื่องใหม่",category:"novel"},
  wishlist_episodes_published:{title:"Wishlist มีตอนใหม่",summary:"เรื่องที่บันทึกไว้มีตอนใหม่",category:"novel"},
  daily_checkin_reminder:{title:"อย่าลืมเช็คอิน",summary:"ตรวจสอบการเช็คอินวันนี้",category:"engagement"},
};
const kinds=new Set<string>(NOTIFICATION_KINDS);
function actor(id:number){if(!Number.isSafeInteger(id)||id<1)throw Error("Invalid notification actor");}
function affected(result:any):number{
  const header=Array.isArray(result)?result[0]:result;
  const n=header?.affectedRows;
  if(!Number.isSafeInteger(n)||n<0)throw Error("Invalid notification write outcome");
  return n;
}
export function createInboxDataStore(database:any):NotificationApiStore {
  if(!database||typeof database.transaction!=="function")throw Error("Notification DB unavailable");
  const bulk={
    transaction:<T>(fn:(tx:InboxBulkTransaction)=>Promise<T>):Promise<T>=>database.transaction(async(tx:any)=>{
      const lockOrCreateOperation=async(userId:number,key:string,kind:PersistedBulkOperation["kind"])=>{
        actor(userId);
        // Serialize FIRST, before checking whether the operation exists.
        // Otherwise two requests for one new key may both observe absence,
        // then race on the unique key after the sequence lock.
        // Recipient insertions must acquire this same sequence lock first.
        const rows=await tx.select({next:sequence.nextSequence}).from(sequence)
          .where(eq(sequence.id,1)).limit(1).for("update");
        if(rows.length!==1||rows[0].next<BigInt(1))throw Error("Notification sequence not initialized");
        // IPE-005: the actor's classified rows (bulk operation + every
        // recipient row this operation is about to touch) must not mutate
        // while the account is a guarded merge source. The assert runs AFTER
        // the sequence lock on purpose - every notification writer (bulk,
        // preference, delivery) takes this same sequence lock first, so the
        // users-row lock can never cross-lock against it.
        await assertAccountMergeClassifiedMutationAllowed(userId,tx);
        const old=await tx.select().from(ops)
          .where(and(eq(ops.actorUserId,userId),eq(ops.operationKey,key))).limit(1).for("update");
        if(old.length)return old[0] as PersistedBulkOperation;
        const cutoff=BigInt(rows[0].next)-BigInt(1);
        await tx.insert(ops).values({actorUserId:userId,operationKey:key,kind,cutoffSequence:cutoff,state:"pending"});
        return {actorUserId:userId,operationKey:key,kind,cutoffSequence:cutoff,
          state:"pending" as const,affected:null};
      };
      return fn({
        lockOrCreateOperation,
        async applyToRecipients(op,now){
          // IPE-005: the recipient rows carry the actor's userId - the same
          // classified boundary as the operation record above.
          await assertAccountMergeClassifiedMutationAllowed(op.actorUserId,tx);
          const constraints=[eq(recipients.userId,op.actorUserId),
            lte(recipients.receivedSequence,op.cutoffSequence),isNull(recipients.dismissedAt)];
          const result=op.kind==="mark_all_read"
            ?await tx.update(recipients).set({readAt:now}).where(and(...constraints,isNull(recipients.readAt)))
            :await tx.update(recipients).set({dismissedAt:now}).where(and(...constraints));
          return affected(result);
        },
        async completeOperation(op,rows){
          const result=await tx.update(ops).set({state:"completed",affected:rows,completedAt:new Date()})
            .where(and(eq(ops.actorUserId,op.actorUserId),eq(ops.operationKey,op.operationKey),
              eq(ops.kind,op.kind),eq(ops.state,"pending"),eq(ops.cutoffSequence,op.cutoffSequence)));
          if(affected(result)!==1)throw Error("Bulk completion conflict");
        },
      });
    }),
  };
  return {
    async listOwnInbox(query:InboxQuery){
      actor(query.actorUserId);
      if(!Number.isSafeInteger(query.limit)||query.limit<1||query.limit>50)throw Error("Invalid inbox page");
      const filters=[eq(recipients.userId,query.actorUserId),isNull(recipients.dismissedAt)];
      if(query.category!=="all")filters.push(eq(recipients.category,query.category));
      if(query.unreadOnly)filters.push(isNull(recipients.readAt));
      if(query.beforeSequence!==null)filters.push(lt(recipients.receivedSequence,query.beforeSequence));
      const rows=await database.select({
        id:recipients.id,eventId:events.id,category:recipients.category,kind:events.kind,
        sourceType:events.sourceType,sourceId:events.sourceId,
        readAt:recipients.readAt,createdAt:recipients.createdAt,
        receivedSequence:recipients.receivedSequence,
      }).from(recipients).innerJoin(events,eq(events.id,recipients.eventId))
        .where(and(...filters)).orderBy(desc(recipients.receivedSequence)).limit(query.limit);
      // Bounded lookups, scoped to the CURRENT owner, never raw event payloads.
      const actions = rows.map((item: any) => receiptActionForSource(item.kind, item.sourceType, item.sourceId));
      const [updates, chapters, orderReceipts] = await Promise.all([
        readWishlistUpdates(database, rows),
        readOwnedChapterReceipts(database, query.actorUserId, actions.filter((a: any) => a?.kind === "chapter").map((a: any) => a.id)),
        readOwnedOrderReceipts(database, query.actorUserId, actions.filter((a: any) => a?.kind === "order").map((a: any) => a.id)),
      ]);
      return rows.map((item:any, index:number)=>{
        if(!kinds.has(item.kind))throw Error("Invalid inbox kind");
        const present=labels[item.kind as NotificationKind];
        if(present.category!==item.category)throw Error("Inbox category mismatch");
        const action = actions[index];
        const chapter = action?.kind === "chapter" ? chapters.get(action.id) : undefined;
        const order = action?.kind === "order" ? orderReceipts.get(action.id) : undefined;
        const update = updates.get(item.eventId);
        const summary = update ? wishlistSummary(update.title, update.labels) : chapter ? chapterReceiptSummary(chapter) : order
          ? orderReceiptSummary(order) : present.summary;
        return {id:String(item.id),...present,summary,
          ...(update ? { novelId: update.novelId } : {}),
          ...(action && (chapter || order) ? {purchaseAction: action} : {}),
          readAt:item.readAt,createdAt:item.createdAt,receivedSequence:BigInt(item.receivedSequence)} as InboxView;
      });
    },
    async countOwnUnread(userId:number){
      actor(userId);
      const rows=await database.select({total:count()}).from(recipients)
        .where(and(eq(recipients.userId,userId),isNull(recipients.readAt),
          isNull(recipients.dismissedAt)));
      const n=rows[0]?.total;
      if(!Number.isSafeInteger(n)||n<0)throw Error("Invalid unread count");
      return n;
    },
    async markOwnRead(userId:number,notificationId:string){
      actor(userId);
      const id=BigInt(notificationId);
      // IPE-005: the read tombstone is a classified mutation of the actor's
      // own recipient row - run it inside the account-merge barrier.
      return database.transaction(async (tx:any) => {
        await assertAccountMergeClassifiedMutationAllowed(userId, tx);
        const where=and(eq(recipients.id,id),eq(recipients.userId,userId),isNull(recipients.dismissedAt));
        const found=await tx.select({readAt:recipients.readAt}).from(recipients).where(where).limit(1);
        if(found.length===0)return false;
        if(found[0].readAt!==null)return true;
        await tx.update(recipients).set({readAt:new Date()})
          .where(and(where,isNull(recipients.readAt)));
        // Recheck in case a simultaneous delete-all dismissed this recipient.
        const current=await tx.select({id:recipients.id}).from(recipients).where(where).limit(1);
        return current.length===1;
      });
    },
    async getOwnPreferences(userId:number){
      actor(userId);
      const rows=await database.select({kind:prefs.kind,enabled:prefs.enabled})
        .from(prefs).where(eq(prefs.userId,userId));
      const result:Partial<Record<NotificationKind,boolean>>={};
      for(const item of rows)if(kinds.has(item.kind))result[item.kind as NotificationKind]=item.enabled;
      return result;
    },
    async setOwnPreference(userId:number,kind:NotificationKind,enabled:boolean){
      actor(userId);
      if(!kinds.has(kind)||typeof enabled!=="boolean")throw Error("Invalid preference");
      await database.transaction(async (tx:any) => {
        // Serialize with delivery insertion: both acquire the global sequence
        // row before touching preferences. A committed opt-out therefore wins
        // over a worker's earlier, non-transactional audience snapshot.
        const lock = await tx.select({next:sequence.nextSequence}).from(sequence)
          .where(eq(sequence.id,1)).limit(1).for("update");
        if(lock.length!==1||BigInt(lock[0].next)<BigInt(1))
          throw Error("Notification sequence not initialized");
        // IPE-005: preferences are the actor's classified settings - a
        // guarded merge source must not gain or change them mid-merge.
        await assertAccountMergeClassifiedMutationAllowed(userId, tx);
        await tx.insert(prefs).values({userId,kind,enabled})
          .onDuplicateKeyUpdate({set:{enabled,updatedAt:new Date()}});
      });
    },
    bulk,
  };
}
