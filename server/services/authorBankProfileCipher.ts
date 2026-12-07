import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { authorBankDetailsSchema, type AuthorBankDetails } from "../../shared/authorBankProfile";
import { storedAuthorApplicationSchema, type StoredAuthorApplication } from "../../shared/authorRegistration";

function unavailable(): never {
  throw new TRPCError({code:"SERVICE_UNAVAILABLE",message:"ระบบจัดเก็บข้อมูลนักเขียนยังไม่พร้อม"});
}
function key(): Buffer {
  const encoded=process.env.AUTHOR_BANK_PROFILE_ENCRYPTION_KEY;
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return unavailable();
  const decoded=Buffer.from(encoded,"base64");
  if(decoded.length!==32 || decoded.toString("base64")!==encoded) return unavailable();
  return decoded;
}
type Domain="author-bank-profile"|"author-registration";
function aad(domain:Domain,userId:number,revision:number) {
  return Buffer.from(`ipenovel:${domain}:v1:${userId}:${revision}`,"utf8");
}
function encrypt(details:unknown,domain:Domain,userId:number,revision:number):string {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",key(),iv);
  cipher.setAAD(aad(domain,userId,revision));
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(details),"utf8"),cipher.final()]);
  return ["v1",iv.toString("base64url"),cipher.getAuthTag().toString("base64url"),ciphertext.toString("base64url")].join(".");
}
function decrypt<T>(envelope:string,domain:Domain,userId:number,revision:number,parse:(input:unknown)=>T):T {
  const secret=key();
  try {
    const [version,nonce,tag,payload,...rest]=envelope.split(".");
    if(version!=="v1"||!nonce||!tag||!payload||rest.length) throw new Error();
    const iv=Buffer.from(nonce,"base64url"), authTag=Buffer.from(tag,"base64url");
    if(iv.length!==12||authTag.length!==16) throw new Error();
    const cipher=createDecipheriv("aes-256-gcm",secret,iv);
    cipher.setAAD(aad(domain,userId,revision));
    cipher.setAuthTag(authTag);
    const plaintext=Buffer.concat([cipher.update(Buffer.from(payload,"base64url")),cipher.final()]).toString("utf8");
    return parse(JSON.parse(plaintext));
  } catch {
    return unavailable();
  }
}
// Preserve the original bank envelope and AAD byte-for-byte.
export function encryptAuthorBankDetails(details:AuthorBankDetails,userId:number,revision:number):string {
  return encrypt(details,"author-bank-profile",userId,revision);
}
export function decryptAuthorBankDetails(envelope:string,userId:number,revision:number):AuthorBankDetails {
  return decrypt(envelope,"author-bank-profile",userId,revision,v=>authorBankDetailsSchema.parse(v));
}
export function encryptAuthorApplication(details:StoredAuthorApplication,userId:number,revision:number):string {
  return encrypt(details,"author-registration",userId,revision);
}
export function decryptAuthorApplication(envelope:string,userId:number,revision:number):StoredAuthorApplication {
  return decrypt(envelope,"author-registration",userId,revision,v=>storedAuthorApplicationSchema.parse(v));
}
