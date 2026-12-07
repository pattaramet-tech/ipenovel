import { z } from "zod";
import { authorBankDetailsSchema } from "./authorBankProfile";

export const APPLICATION_NOTICE_VERSION = "author-registration-v1";
const name = z.string().trim().min(2).max(160).regex(new RegExp(String.raw`^[\p{L}\p{M}\p{N} .&()'-]+$`, "u"));
export const authorApplicationSchema = z.object({
  legalName: name,
  penName: z.string().trim().min(1).max(120).refine(s=>!/[\x00-\x1f\x7f]/.test(s)),
  phone: z.string().trim().regex(/^0[0-9]{8,9}$/),
  bank: authorBankDetailsSchema,
  consent: z.literal(true),
  noticeVersion: z.literal(APPLICATION_NOTICE_VERSION),
}).strict();
export const storedAuthorApplicationSchema=authorApplicationSchema.extend({email:z.string().email().max(320)}).strict();
export const authorApplicationSubmitSchema=z.object({
  expectedAccountId:z.number().int().positive(),
  revision:z.number().int().min(0).max(2147483646),
  application:authorApplicationSchema,
}).strict();
export type AuthorApplication=z.infer<typeof authorApplicationSchema>;
export type StoredAuthorApplication=z.infer<typeof storedAuthorApplicationSchema>;
