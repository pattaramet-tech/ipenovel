// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { selectPage, useScopedPageSelection } from "./useScopedPageSelection";

describe("scoped management selection", () => {
  it("deduplicates selected rows without mutating the prior page selection", () => {
    const before = new Set([2, 9]);
    expect([...selectPage(before, [2, 3, 3], true)]).toEqual([2, 9, 3]);
    expect([...before]).toEqual([2, 9]);
  });
  it("deselects only page rows and keeps choices on other pages", () => {
    expect([...selectPage(new Set([2, 3, 9]), [2, 3, 5], false)]).toEqual([9]);
  });
  it("clears immediately when a filter changes and does not restore a stale selection", () => {
    const { result, rerender } = renderHook(({scope}) => useScopedPageSelection(scope), { initialProps: { scope: "draft" } });
    act(() => result.current.update([2], true));
    expect([...result.current.selected]).toEqual([2]);
    rerender({ scope: "published" });
    expect(result.current.selected.size).toBe(0);
    rerender({ scope: "draft" });
    expect(result.current.selected.size).toBe(0);
  });
  it("retains choices within the same scope and supports clear", () => {
    const { result, rerender } = renderHook(() => useScopedPageSelection("scope"));
    act(() => result.current.update([2], true));
    rerender();
    act(() => result.current.update([9], true));
    expect([...result.current.selected]).toEqual([2, 9]);
    act(() => result.current.clear());
    expect(result.current.selected.size).toBe(0);
  });
});
