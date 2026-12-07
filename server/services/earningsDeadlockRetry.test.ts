import {describe,it,expect,vi} from "vitest";
import {retryEarningsDeadlock} from "./earningsDeadlockRetry";
describe("earnings transaction retry",()=>{
  it("retries a wrapped confirmed deadlock on a fresh attempt",async()=>{
    const attempt=vi.fn().mockRejectedValueOnce({cause:{errno:1213}}).mockResolvedValue("ok");
    expect(await retryEarningsDeadlock(attempt)).toBe("ok");expect(attempt).toHaveBeenCalledTimes(2);
  });
  it("bounds retries",async()=>{
    const error={code:"ER_LOCK_DEADLOCK"};const attempt=vi.fn().mockRejectedValue(error);
    await expect(retryEarningsDeadlock(attempt)).rejects.toBe(error);expect(attempt).toHaveBeenCalledTimes(3);
  });
  it.each([{errno:1205},{code:"ECONNRESET"},{errno:1062},new Error("deadlock text")])("does not retry ambiguous or non-deadlock errors",async error=>{
    const attempt=vi.fn().mockRejectedValue(error);await expect(retryEarningsDeadlock(attempt)).rejects.toBe(error);expect(attempt).toHaveBeenCalledTimes(1);
  });
});
