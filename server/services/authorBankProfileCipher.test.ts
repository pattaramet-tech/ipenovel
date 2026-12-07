import { createCipheriv } from "node:crypto";
import { describe,it,expect,beforeEach,afterEach,vi } from "vitest";
import { encryptAuthorBankDetails,decryptAuthorBankDetails } from "./authorBankProfileCipher";
import { authorBankSaveSchema } from "../../shared/authorBankProfile";

const fixture={bankName:"ธนาคารทดสอบ",accountHolder:"นายทดสอบ สมมติ",accountNumber:"0012345678"};
describe("author bank profile crypto and input contract",()=>{
  beforeEach(()=>vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,19).toString("base64")));
  afterEach(()=>vi.unstubAllEnvs());
  it("round trips with random authenticated encryption bound to account and revision",()=>{
    const a=encryptAuthorBankDetails(fixture,1,1), b=encryptAuthorBankDetails(fixture,1,1);
    expect(a).not.toEqual(b);
    expect(a).not.toContain(fixture.accountNumber);
    expect(a).not.toContain(fixture.accountHolder);
    expect(decryptAuthorBankDetails(a,1,1)).toEqual(fixture);
    expect(()=>decryptAuthorBankDetails(a,2,1)).toThrow();
    expect(()=>decryptAuthorBankDetails(a,1,2)).toThrow();
    const fields=a.split(".");
    fields[2]=Buffer.alloc(16,0).toString("base64url");
    expect(()=>decryptAuthorBankDetails(fields.join("."),1,1)).toThrow();
  });
  it("decrypts an envelope created using the exact AUTHOR-03 v1 format",()=>{
    const iv=Buffer.alloc(12,31);
    const cipher=createCipheriv("aes-256-gcm",Buffer.alloc(32,19),iv);
    cipher.setAAD(Buffer.from("ipenovel:author-bank-profile:v1:1:1","utf8"));
    const ciphertext=Buffer.concat([cipher.update(JSON.stringify(fixture),"utf8"),cipher.final()]);
    const original=["v1",iv.toString("base64url"),cipher.getAuthTag().toString("base64url"),ciphertext.toString("base64url")].join(".");
    expect(decryptAuthorBankDetails(original,1,1)).toEqual(fixture);
  });
  it("fails closed on missing, invalid or changed key",()=>{
    const ciphertext=encryptAuthorBankDetails(fixture,1,1);
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY","");
    expect(()=>encryptAuthorBankDetails(fixture,1,1)).toThrow();
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY","invalid");
    expect(()=>decryptAuthorBankDetails(ciphertext,1,1)).toThrow();
    vi.stubEnv("AUTHOR_BANK_PROFILE_ENCRYPTION_KEY",Buffer.alloc(32,20).toString("base64"));
    expect(()=>decryptAuthorBankDetails(ciphertext,1,1)).toThrow();
  });
  it("preserves leading zeroes and rejects malformed or over-posted fields",()=>{
    const input={...fixture,expectedRevision:0,confirmed:true};
    expect(authorBankSaveSchema.parse(input).accountNumber).toBe("0012345678");
    for(const invalid of [{accountNumber:"123-456789"},{accountNumber:"１２３４５６７８"},{accountNumber:"123"},{accountHolder:" "},{bankName:"<script>"},{expectedRevision:-1},{confirmed:false},{userId:2}]) {
      expect(authorBankSaveSchema.safeParse({...input,...invalid}).success).toBe(false);
    }
  });
});
