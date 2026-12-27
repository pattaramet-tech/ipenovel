import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { resolveAdminAccessState as access } from "../client/src/_core/hooks/adminAccess";
import { appRouter } from "./routers";
import * as db from "./db";
import type { TrpcContext } from "./_core/context";

const pages = ["AdminDashboard", "AdminCouponsPage", "AdminBannersPage", "AdminDashboardNew"];
const layout = readFileSync("client/src/components/AdminLayout.tsx", "utf8");
const visitor = () => appRouter.createCaller({
  req: { headers: {} } as TrpcContext["req"], res: {} as TrpcContext["res"],
  user: null, authSession: null, authSessionExpiresAt: null,
});

// Inspect component bodies only. Event handlers have independent return paths.
function inspect(name: string) {
  const path = "client/src/pages/" + name + ".tsx";
  const ast = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const component = ast.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!component?.body) throw Error("No component " + name);
  let firstReturn = Infinity;
  const hooks: ts.CallExpression[] = [];
  function walk(node: ts.Node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) firstReturn = Math.min(firstReturn, node.getStart());
    if (ts.isCallExpression(node) && /(?:^|\.)use[A-Z]/.test(node.expression.getText())) hooks.push(node);
    ts.forEachChild(node, walk);
  }
  walk(component.body);
  const queries = hooks.filter(h => h.expression.getText().endsWith(".useQuery"));
  return { firstReturn, hooks, queries };
}
function verify(name: string) {
  const { firstReturn, hooks, queries } = inspect(name);
  expect(Number.isFinite(firstReturn)).toBe(true);
  expect(queries.length).toBeGreaterThan(0);
  expect(hooks.some(h => h.expression.getText() === "useAuth")).toBe(true);
  for (const hook of hooks) expect(hook.getStart(), hook.getText()).toBeLessThan(firstReturn);
}

describe("Admin Pages Hook Order", () => {
  it("should declare all hooks before conditional returns", () => {
    pages.forEach(verify);
  });

  it("should use enabled flag on queries instead of conditional returns", () => {
    for (const page of pages) {
      const { queries } = inspect(page);
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) expect(q.arguments[1]?.getText()).toMatch(/enabled:\s*(?:shouldFetchAdminData|!!user && user.role === "admin"|false)/);
    }
  });

  it("should not call hooks after early returns", () => {
    for (const name of pages) {
      const { firstReturn, hooks } = inspect(name);
      expect(hooks.filter(h => h.getStart() >= firstReturn)).toEqual([]);
      expect(hooks.length).toBeGreaterThan(1);
    }
  });
});

describe("Admin Pages Auth Transitions", () => {
  it("should show loading state while auth is resolving", () => {
    expect(access({ loading: true, user: null })).toBe("loading");
    expect(layout).toContain('if (accessState === "loading")');
  });

  it("should show unauthorized UI when not authenticated", () => {
    expect(access({ loading: false, user: null })).toBe("unauthenticated");
    expect(layout).toContain('if (accessState === "unauthenticated")');
  });

  it("should show forbidden UI when user is not admin", () => {
    expect(access({ loading: false, user: { role: "user" } })).toBe("forbidden");
    expect(layout).toContain('if (accessState === "forbidden")');
  });

  it("should show admin UI when user is authenticated and admin", () => {
    expect(access({ loading: false, user: { role: "admin" } })).toBe("allowed");
    expect(layout).toContain('accessState==="allowed"');
  });
});

describe("Admin Pages Query Behavior", () => {
  it("should not fetch data until user is admin", () => {
    for (const role of ["user", "author"]) expect(access({ loading: false, user: { role } })).toBe("forbidden");
    expect(inspect("AdminDashboard").queries.every(q => q.arguments[1].getText().includes("enabled: shouldFetchAdminData"))).toBe(true);
  });

  it("should refetch data when auth state changes", () => {
    const transitions = [null, { role: "admin" }, null];
    expect(transitions.map(user => access({ user, loading: false }) === "allowed")).toEqual([false, true, false]);
    expect(readFileSync("client/src/pages/AdminDashboard.tsx", "utf8")).toContain('resolveAdminAccessState({ loading: authLoading, user, authMeError }) === "allowed"');
  });

  it("should handle loading states correctly", () => {
    expect(access({ loading: true, user: { role: "admin" } })).toBe("loading");
    expect(access({ loading: false, user: null, authMeError: Error("offline") })).toBe("error");
  });
});

describe("Admin Pages Fixed", () => {
  it("AdminDashboard should have correct hook order", () => {
    verify("AdminDashboard");
  });

  it("AdminCouponsPage should have correct hook order", () => {
    verify("AdminCouponsPage");
  });

  it("AdminBannersPage should have correct hook order", () => {
    verify("AdminBannersPage");
  });

  it("AdminDashboardNew should have correct hook order", () => {
    verify("AdminDashboardNew");
  });
});

describe("Core Flow Regression", () => {
  it("should not break novel browsing", async () => {
    const list = vi.spyOn(db, "getAllNovels").mockResolvedValue([]);
    try {
      await expect(visitor().novels.list()).resolves.toEqual([]);
      expect(list).toHaveBeenCalledOnce();
    } finally { list.mockRestore(); }
  });

  it("should not break order/payment logic", async () => {
    await expect(visitor().orders.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(visitor().orders.detail({ orderId: 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("should not break user authentication", async () => {
    await expect(visitor().auth.me()).resolves.toBeNull();
  });

  it("should not break My Novels access", async () => {
    await expect(visitor().myNovels.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});
