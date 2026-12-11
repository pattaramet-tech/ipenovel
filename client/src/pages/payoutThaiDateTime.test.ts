import {describe,expect,it} from "vitest";
import {toBangkokIso} from "./payoutThaiDateTime";
describe("Thai payout date and time",()=>{
 it("uses Bangkok offset without shifting the operator-entered time",()=>expect(toBangkokIso("2026-12-16T16:45")).toBe("2026-12-16T16:45:00+07:00"));
 it.each(["","2026-02-29T12:00","2026-13-01T12:00","2026-12-16T24:00","2026-12-16T12:61","2026-12-16T12:00Z"])("rejects invalid local time %s",value=>expect(toBangkokIso(value)).toBeNull());
});
