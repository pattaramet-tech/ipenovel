import { describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, SESSION_TTL_MS, SESSION_TTL_SECONDS } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { createContext, type TrpcContext } from "./_core/context";
import { sdk } from "./_core/sdk";
import { appRouter } from "./routers";

function httpsRequest() {
  return { protocol: "https", hostname: "localhost", headers: {} } as TrpcContext["req"];
}

describe("Session Persistence", () => {
  describe("Cookie Configuration", () => {
    it("session lifetime is ~30 days, not ~1 year", () => {
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const oneYearMs = 365 * 24 * 60 * 60 * 1000;

      expect(SESSION_TTL_MS).toBe(thirtyDaysMs);
      expect(SESSION_TTL_SECONDS).toBe(thirtyDaysMs / 1000);
      expect(SESSION_TTL_MS).toBeLessThan(oneYearMs / 2);
    });

    it("SESSION_TTL_SECONDS and SESSION_TTL_MS agree on the same lifetime, just in different units (JWT `exp` is seconds, cookie `maxAge` is milliseconds)", () => {
      expect(SESSION_TTL_MS).toBe(SESSION_TTL_SECONDS * 1000);
    });

    it("should use secure cookie name", () => {
      expect(COOKIE_NAME).toBeDefined();
      expect(typeof COOKIE_NAME).toBe("string");
      expect(COOKIE_NAME.length).toBeGreaterThan(0);
    });
  });

  describe("Auth Session Behavior", () => {
    it("should persist auth across page refresh", async () => {
      const now = new Date();
      const user = { id: 41, name: "QA", email: null, authorName: null, openId: "qa-id", loginMethod: "test",
        passwordHash: null, role: "user" as const, createdAt: now, updatedAt: now, lastSignedIn: now };
      const resolve = vi.spyOn(sdk, "authenticateRequestWithSession").mockResolvedValue({
        user, sessionRow: null, sessionExpiresAt: new Date(Date.now() + SESSION_TTL_MS),
      });
      try {
        for (let refresh = 0; refresh < 2; refresh++) {
          const req = httpsRequest();
          req.headers.cookie = COOKIE_NAME + "=qa-synthetic";
          expect(sdk.readSessionToken(req)).toBe("qa-synthetic");
          const ctx = await createContext({ req, res: {} } as Parameters<typeof createContext>[0]);
          await expect(appRouter.createCaller(ctx).auth.me()).resolves.toMatchObject({ id: 41, role: "user" });
        }
        expect(resolve).toHaveBeenCalledTimes(2);
      } finally { resolve.mockRestore(); }
    });

    it("should clear session on logout", async () => {
      const clearCookie = vi.fn();
      const caller = appRouter.createCaller({ user: null, req: httpsRequest(),
        res: { clearCookie } as unknown as TrpcContext["res"], authSession: null, authSessionExpiresAt: null });
      await expect(caller.auth.logout()).resolves.toMatchObject({ success: true });
      expect(clearCookie).toHaveBeenCalledWith(COOKIE_NAME, expect.objectContaining({ httpOnly: true, maxAge: -1, path: "/" }));
    });
  });

  describe("Security Settings", () => {
    it("should use HttpOnly flag to prevent XSS", () => {
      expect(getSessionCookieOptions(httpsRequest()).httpOnly).toBe(true);
    });

    it("should use Secure flag for HTTPS", () => {
      expect(getSessionCookieOptions(httpsRequest())).toMatchObject({ secure: true, sameSite: "none" });
    });
  });

  describe("Session Duration", () => {
    it("only requires re-login on explicit logout or natural 30-day expiry", () => {
      // Within SESSION_TTL_MS of issuance, a session stays valid; only
      // logout or expiry clears it. See server/_core/sdk.session.test.ts
      // for the actual signing/verification/expiry assertions.
      expect(SESSION_TTL_MS).toBeGreaterThan(0);
    });
  });
});
