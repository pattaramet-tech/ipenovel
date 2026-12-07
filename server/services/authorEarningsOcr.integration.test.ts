import {afterEach,beforeAll,describe,it,expect,vi} from "vitest";
import {eq} from "drizzle-orm";
import {authorEarningsLedger,novels,orders,payments,purchases} from "../../drizzle/schema";
import * as db from "../db";
import {ensureVerifiedTestDb} from "../test-helpers/testDb";
import {createTestUser,createTestNovel,createTestEpisode,createTestOrder,createTestOrderItem,createTestPayment} from "../test-helpers/fixtures";
vi.mock("../ocr-slip-verification-v2",()=>({parseSlipImage:vi.fn(async()=>({technicalError:false}))}));
vi.mock("../ocr-slip-integration-staging",()=>({processSlipVerificationStaging:vi.fn()}));
vi.mock("../_core/ocr-effective-config",()=>({getEffectiveOCRConfig:vi.fn(async()=>({enabled:true,autoApproveEnabled:true,shadowModeEnabled:false}))}));
vi.mock("./ocrImageInputService",()=>({prepareSlipImageForOcr:vi.fn(async()=> "https://example.invalid/synthetic-slip")}));
vi.mock("./discordNotificationService",()=>({sendOCRReviewNotification:vi.fn(async()=>{})}));
import {processSlipVerificationStaging} from "../ocr-slip-integration-staging";
import {submitPaymentSlip} from "./slipSubmissionService";
const verify=vi.mocked(processSlipVerificationStaging);
async function fixture(){
  const conn=await ensureVerifiedTestDb();
  const author=(await createTestUser({role:"author"})).id,buyer=(await createTestUser()).id;
  const novel=(await createTestNovel()).id;
  await conn.update(novels).set({authorUserId:author}).where(eq(novels.id,novel));
  const episode=(await createTestEpisode(novel,{price:"100.00"})).id;
  const order=await createTestOrder(buyer);
  await createTestOrderItem({orderId:order.id,novelId:novel,episodeId:episode});
  const payment=await createTestPayment(order.id);
  return {conn,author,order,payment,input:{orderId:order.id,userId:buyer,slipImageUrl:"https://example.invalid/synthetic-slip"}};
}
const verified={isAutoApproved:true,isShadowMode:false,ocrConfidence:99,ocrDecision:"auto_approved",extractedData:{amount:100},breakdown:{},fingerprint:null,duplicateStatus:{isDuplicateReference:false,isDuplicateFingerprint:false}};
describe("OCR earnings transaction with synthetic verification boundary",()=>{
  beforeAll(async()=>{await ensureVerifiedTestDb();});
  afterEach(()=>vi.clearAllMocks());
  it("captures auto-approved order and never replays a finalized slip",async()=>{
    verify.mockResolvedValue(verified as any);
    const {conn,author,order,payment,input}=await fixture();
    expect(await submitPaymentSlip(input)).toMatchObject({status:"approved",isAutoApproved:true});
    const [row]=await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id));
    expect(row).toMatchObject({authorUserId:author,paymentId:payment.id,grossSatang:"10000",authorSatang:"5000",attribution:"author"});
    expect((await conn.select().from(payments).where(eq(payments.id,payment.id)))[0].approvalSource).toBe("auto");
    await expect(submitPaymentSlip(input)).rejects.toThrow();
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id))).toEqual([row]);
  });
  it("shadow result leaves the order unapproved and creates no ledger",async()=>{
    verify.mockResolvedValue({...verified,isShadowMode:true} as any);
    const {conn,order,input}=await fixture();
    expect(await submitPaymentSlip(input)).toMatchObject({status:"pending_review"});
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id))).toEqual([]);
    expect(await conn.select().from(purchases).where(eq(purchases.orderId,order.id))).toEqual([]);
  });
  it("does not reapprove an order finalized during OCR processing",async()=>{
    const {conn,order,payment,input}=await fixture();
    const {approvePayment}=await import("./orderService");
    const admin=(await createTestUser({role:"admin"})).id;
    verify.mockImplementationOnce(async()=>{await approvePayment(payment.id,String(admin));return verified as any;});
    await submitPaymentSlip(input);
    const [saved]=await conn.select().from(payments).where(eq(payments.id,payment.id));
    expect(saved.approvalSource).toBe("manual");
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId,order.id))).toHaveLength(1);
  });
});
