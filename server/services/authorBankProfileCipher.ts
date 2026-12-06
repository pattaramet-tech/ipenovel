import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { authorBankDetailsSchema, type AuthorBankDetails } from "../../shared/authorBankProfile";

function unavailable(): never {
  throw new TRPCError({code:"SERVICE_UNAVAILABLE",message:"ระบบจัดเก็บบัญชีรับเงินยังไม่พร้อม"});
}
function key(): Buffer {
  const encoded=process.env.AUTHOR_BANK_PROFILE_ENCRYPTION_KEY;
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return unavailable();
  const decoded=Buffer.from(encoded,"base64");
  if(decoded.length!==32 || decoded.toString("base64")!==encoded) return unavailable();
  return decoded;
}
function aad(userId:number,revision:number) {
  return Buffer.from(`ipenovel:author-bank-profile:v1:${userId}:${revision}`,"utf8");
}
export function encryptAuthorBankDetails(details:AuthorBankDetails,userId:number,revision:number):string {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",key(),iv);
  cipher.setAAD(aad(userId,revision));
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(details),"utf8"),cipher.final()]);
  return ["v1",iv.toString("base64url"),cipher.getAuthTag().toString("base64url"),ciphertext.toString("base64url")].join(".");
}
export function decryptAuthorBankDetails(envelope:string,userId:number,revision:number):AuthorBankDetails {
  const secret=key();
  try {
    const [version,nonce,tag,payload,...rest]=envelope.split(".");
    if(version!=="v1"||!nonce||!tag||!payload||rest.length) throw new Error();
    const iv=Buffer.from(nonce,"base64url"), authTag=Buffer.from(tag,"base64url");
    if(iv.length!==12||authTag.length!==16) throw new Error();
    const cipher=createDecipheriv("aes-256-gcm",secret,iv);
    cipher.setAAD(aad(userId,revision));
    cipher.setAuthTag(authTag);
    const plaintext=Buffer.concat([cipher.update(Buffer.from(payload,"base64url")),cipher.final()]).toString("utf8");
    return authorBankDetailsSchema.parse(JSON.parse(plaintext));
  } catch {
    // Never put ciphertext, plaintext, key material or decoder errors in a response/log.
    return unavailable();
  }
}
