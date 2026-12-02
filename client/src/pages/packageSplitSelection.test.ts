import { describe, expect, it } from "vitest";
import { selectVisiblePackages, clearVisiblePackages } from "./packageSplitSelection";
const rows = [{packageEpisodeId:1,status:"splittable"},{packageEpisodeId:2,status:"needs_attention"},{packageEpisodeId:3,status:"splittable"},{packageEpisodeId:4,status:"already_split"},{packageEpisodeId:5,status:"splittable"}];
describe("package split page selection", () => {
  it("selects eligible only, respects cap, preserves other pages", () => { expect(selectVisiblePackages([99], rows, 3)).toEqual([99,1,3]); });
  it("does not duplicate or select blocked rows", () => { expect(selectVisiblePackages([1], rows, 5)).toEqual([1,3,5]); });
  it("does not add beyond cap", () => { expect(selectVisiblePackages([9,8], rows, 2)).toEqual([9,8]); });
  it("clears visible selection only", () => { expect(clearVisiblePackages([99,1,3], rows)).toEqual([99]); });
});
