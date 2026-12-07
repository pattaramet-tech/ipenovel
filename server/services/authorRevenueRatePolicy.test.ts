import {describe,it,expect} from "vitest";
import {DEFAULT_AUTHOR_SHARE_BPS,nextAuthorRateDate} from "./authorRevenueRatePolicy";
describe("author revenue rate period policy",()=>{
  it("uses 50/50 by default",()=>expect(DEFAULT_AUTHOR_SHARE_BPS).toBe(5000));
  it.each([
    ["2026-12-15T16:59:59Z","2026-12-16"],
    ["2026-12-15T17:00:00Z","2027-01-01"],
    ["2026-12-31T16:59:59Z","2027-01-01"],
    ["2026-12-31T17:00:00Z","2027-01-16"],
    ["2028-02-29T00:00:00Z","2028-03-01"],
    ["2026-12-01T00:00:00Z","2026-12-16"],
  ])("next strict Bangkok boundary at %s is %s",(at,expected)=>expect(nextAuthorRateDate(new Date(at))).toBe(expected));
});
