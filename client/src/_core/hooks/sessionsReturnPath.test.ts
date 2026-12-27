import { describe, expect, it } from "vitest";
import {
  buildSessionsChooserPath,
  isSessionsRoute,
  readSessionsReturnPath,
  safeInternalReturnPath,
} from "./sessionsReturnPath";

describe("session chooser navigation", () => {
  it.each([
    "/novels?sort=popular&page=3#list",
    "/admin/novels",
    "/author",
    "/novels?q=%E0%B8%81%20a",
  ])("returns to %s", target => {
    expect(readSessionsReturnPath(buildSessionsChooserPath(target))).toBe(
      target
    );
  });
  it.each([
    "",
    "login",
    "https://example.org",
    "//example.org",
    "/%2Fexample.org",
    "/\\example.org",
    "/%5Cexample.org",
    "/x/..//example.org",
    "/profile/sessions/",
    "/PrOfIlE/Sessions?next=a",
    "/a/../%70rofile/sessions",
    "/api/oauth/callback?code=example",
    "/login",
    "/auth/callback",
    "/%ZZ",
    "/%0a/host",
    "/novels?code=example&state=abc",
    "/novels?access_token=example",
  ])("rejects an unsafe or recursive target %s", target => {
    expect(safeInternalReturnPath(target)).toBeNull();
    expect(buildSessionsChooserPath(target)).toBe("/profile/sessions");
    expect(
      readSessionsReturnPath(
        "/profile/sessions?returnTo=" + encodeURIComponent(target)
      )
    ).toBe("/");
  });
  it("recognizes the current chooser without matching unrelated pages", () => {
    expect(isSessionsRoute("/profile/sessions/")).toBe(true);
    expect(isSessionsRoute("/profile/sessions-old")).toBe(false);
    expect(readSessionsReturnPath("/profile/sessions")).toBe("/");
  });
});
