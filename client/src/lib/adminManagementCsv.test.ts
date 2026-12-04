import { expect, it } from "vitest";
import { csvCell } from "./adminManagementCsv";

it("escapes data and neutralizes spreadsheet formulas", () => {
  expect(csvCell('ตอนไทย, "หนึ่ง"')).toBe('"ตอนไทย, ""หนึ่ง"""');
  for (const raw of ["=1+1", "  +3", "-2", "@SUM(A1)", "\tfoo", "＝1"]) {
    expect(csvCell(raw)).toBe("\"'" + raw + "\"");
  }
  expect(csvCell(2)).toBe('"2"');
});
