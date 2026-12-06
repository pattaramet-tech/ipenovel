import { z } from "zod";

// Thai bank transfer details only; this is syntax validation, not proof of ownership.
export const authorBankDetailsSchema = z.object({
  bankName: z.string().trim().min(2).max(100).regex(new RegExp(String.raw`^[\p{L}\p{M}\p{N} .&()'-]+$`, "u")),
  accountHolder: z.string().trim().min(2).max(160).regex(new RegExp(String.raw`^[\p{L}\p{M}\p{N} .&()'-]+$`, "u")),
  accountNumber: z.string().trim().regex(/^[0-9]{8,16}$/),
}).strict();
export const authorBankSaveSchema = authorBankDetailsSchema.extend({
  expectedRevision: z.number().int().min(0).max(2147483646),
  confirmed: z.literal(true),
}).strict();
export type AuthorBankDetails = z.infer<typeof authorBankDetailsSchema>;
export type AuthorBankSave = z.infer<typeof authorBankSaveSchema>;
