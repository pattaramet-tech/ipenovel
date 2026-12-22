import { describe, expect, it } from "vitest";
import { identicalPackMarkerLines } from "./packageMergeMarkers";

describe("Merge-only treatment of inline hash markers", () => {
  const range = { start: 701, end: 703 };
  const body = "บทที่ 701 เริ่มต้น\nเนื้อหา\n#26\nข้อความต่อเนื่อง\nบทที่ 702\nเนื้อหา\nบทที่ 703\nจบ";
  const markers = (text: string) => [...identicalPackMarkerLines(text, text, range)];
  it("identifies just the out-of-range line anchored between complete chapters", () => {
    expect(markers(body)).toEqual([2]);
    expect(markers(body.replaceAll("\n","\r\n"))).toEqual([2]);
    expect([...identicalPackMarkerLines(body, body + "!", range)]).toEqual([]);
    expect([...identicalPackMarkerLines(body, body, null)]).toEqual([]);
  });

  it.each([
    body.replace("#26", "#702"),
    body.replace("#26", "บทที่ 26"),
    body.replace("#26", "#26\n#27"),
    body.replace("#26", "#26.5"),
    body.replace("บทที่ 702", "บทที่ 701"),
    body.replace("บทที่ 702", "ข้อความ"),
    body.replaceAll("บทที่ ", "#"),
    "#26\n" + body,
    body + "\n#26",
  ])("rejects ambiguous cases (%#)", text => {
    expect(markers(text)).toEqual([]);
  });
});
