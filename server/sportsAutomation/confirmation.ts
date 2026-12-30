import { createHash } from "node:crypto";

export type Confirmation = { at: number; digest: string };
export const confirmationDigest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function validatePair(
  first: Confirmation,
  second: Confirmation
): boolean {
  if (
    !first ||
    !second ||
    !Number.isSafeInteger(first.at) ||
    !Number.isSafeInteger(second.at) ||
    first.at <= 0 ||
    typeof first.digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(first.digest) ||
    first.digest !== second.digest
  )
    return false;
  const gap = second.at - first.at;
  return gap >= 900_000 && gap <= 2_700_000;
}

export type Receipt = {
  matchId: number;
  externalId: number;
  body: string;
  checksum: string;
};

// This checksum detects corruption. It does not authenticate a privileged database writer.
export function matchesReceipt(
  receipt: Receipt,
  facts: object,
  now: number,
  kickoff: number
) {
  try {
    if (confirmationDigest(receipt.body) !== receipt.checksum) return false;
    const { first, second } = JSON.parse(receipt.body);
    return (
      validatePair(first, second) &&
      first.at > kickoff &&
      second.at <= now &&
      first.digest === confirmationDigest(JSON.stringify(facts)) &&
      receipt.body === JSON.stringify({ v: 1, facts, first, second })
    );
  } catch {
    return false;
  }
}
