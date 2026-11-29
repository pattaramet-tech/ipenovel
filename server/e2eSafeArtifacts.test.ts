/**
 * IPE-140-R02 - evidence that cannot leak a session, and the CI wiring that
 * keeps it that way.
 *
 *   - the recording policy (e2e/support/artifacts.ts): a context that may
 *     carry a session records no trace and no video;
 *   - the safe-evidence collector (scripts/lib/safeEvidence.mjs): only
 *     screenshots and ARIA snapshots leave the runner, after a secret scan;
 *   - the guards of the CI session matrix (scripts/lib/localSessionMatrix.mjs);
 *   - the workflows and playwright.config.ts are pinned to use exactly that.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionArtifactsMustBeSafe, wantsSafeArtifacts } from "../e2e/support/artifacts";
import {
  collectSafeEvidence,
  EVIDENCE_MARKER,
  findSecrets,
  isEvidenceFile,
  assertDisposableOutputDir,
} from "../scripts/lib/safeEvidence.mjs";
import {
  findRecordingArtifacts,
  parseDisposableDatabaseUrl,
  redact,
} from "../scripts/lib/localSessionMatrix.mjs";

const repoRoot = path.resolve(__dirname, "..");
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2Nzg";
const COOKIE = "app_session_id=abcdefghijklmnopqrstuvwxyz0123456789";

const tempDirs: string[] = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipe-evidence-"));
  tempDirs.push(dir);
  return dir;
}
function write(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const listFiles = (dir: string): string[] => {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else found.push(path.relative(dir, fullPath).split(path.sep).join("/"));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found.sort();
};
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("recording policy: a session-bearing context leaves no trace and no video", () => {
  it("forces safe artifacts for the Production staging host, whatever the flag says", () => {
    expect(
      sessionArtifactsMustBeSafe("https://production-staging.ipenovel.com", undefined)
    ).toBe(true);
    expect(sessionArtifactsMustBeSafe("https://production-staging.ipenovel.com", "0")).toBe(
      true
    );
    expect(sessionArtifactsMustBeSafe("https://production-staging.ipenovel.com", "")).toBe(true);
  });

  it("opts in with E2E_SAFE_ARTIFACTS=1|true|yes for other targets", () => {
    for (const flag of ["1", "true", "YES", " true "]) {
      expect(wantsSafeArtifacts(flag)).toBe(true);
      expect(sessionArtifactsMustBeSafe("https://r2-preview.ipenovel.com", flag)).toBe(true);
      expect(sessionArtifactsMustBeSafe("http://127.0.0.1:3901", flag)).toBe(true);
    }
    for (const flag of [undefined, "", "0", "false", "no"]) {
      expect(wantsSafeArtifacts(flag)).toBe(false);
    }
  });

  it("keeps recording elsewhere unless asked, and never trusts a malformed URL", () => {
    expect(sessionArtifactsMustBeSafe("https://r2-preview.ipenovel.com", undefined)).toBe(false);
    expect(sessionArtifactsMustBeSafe("http://127.0.0.1:3901", undefined)).toBe(false);
    expect(sessionArtifactsMustBeSafe("not a url", undefined)).toBe(false);
    // A lookalike host is not the staging host.
    expect(
      sessionArtifactsMustBeSafe("https://production-staging.ipenovel.com.evil.example", undefined)
    ).toBe(false);
  });
});

describe("playwright.config.ts and the gate apply the policy", () => {
  const config = fs
    .readFileSync(path.join(repoRoot, "playwright.config.ts"), "utf8")
    .replace(/\r\n/g, "\n");

  it("switches trace and video off in safe mode and keeps failure screenshots", () => {
    expect(config).toContain(
      "const safeArtifacts = sessionArtifactsMustBeSafe(\n  e2eBaseUrl,\n  process.env.E2E_SAFE_ARTIFACTS\n);"
    );
    expect(config).toContain('? { trace: "off" as const, video: "off" as const }');
    expect(config).toContain('screenshot: "only-on-failure" as const');
    // Every project inherits the switch, and none may record on its own.
    const projects = config.slice(config.indexOf("projects: ["));
    expect(projects.length).toBeGreaterThan(0);
    expect(projects).not.toMatch(/trace:\s*"(?!off")/);
    expect(projects).not.toMatch(/video:\s*"(?!off")/);
    const recording = config.match(/\.\.\.recording/g) ?? [];
    expect(recording.length).toBeGreaterThan(0);
  });

  it("the staging gate tells Playwright to record nothing", () => {
    const gate = fs
      .readFileSync(path.join(repoRoot, "scripts", "e2e-production-staging-gate.mjs"), "utf8")
      .replace(/\r\n/g, "\n");
    const runProject = gate.indexOf("function runProject(");
    const flag = gate.indexOf('E2E_SAFE_ARTIFACTS: "1"');
    expect(runProject).toBeGreaterThan(-1);
    expect(flag).toBeGreaterThan(runProject);
    expect(flag).toBeLessThan(gate.indexOf("async function main()"));
  });
});

describe("the staging workflow uploads only what the collector produced", () => {
  const workflow = fs
    .readFileSync(
      path.join(repoRoot, ".github", "workflows", "production-staging-regression.yml"),
      "utf8"
    )
    .replace(/\r\n/g, "\n");
  const collectStep = workflow.indexOf("- name: Collect safe Playwright evidence");
  const uploadStep = workflow.indexOf("- name: Upload safe Playwright evidence");
  const uploadBlock = uploadStep === -1 ? "" : workflow.slice(uploadStep, uploadStep + 420);

  it("collects before it uploads", () => {
    expect(collectStep).toBeGreaterThan(-1);
    expect(uploadStep).toBeGreaterThan(collectStep);
    expect(workflow.slice(collectStep, uploadStep)).toContain("node scripts/e2e-safe-evidence.mjs");
    expect(workflow.slice(collectStep, uploadStep)).toContain("--from test-results/playwright");
    expect(workflow.slice(collectStep, uploadStep)).toContain("--to staging-evidence");
  });

  it("never uploads the HTML report or the raw Playwright output again", () => {
    expect(workflow).not.toContain("playwright-report/");
    expect(uploadBlock).toContain("path: staging-evidence/");
    expect(uploadBlock).not.toContain("test-results/");
    // The artifact keeps its name, so the existing diagnostic recipe still works.
    expect(uploadBlock).toContain("name: production-staging-playwright-${{ github.run_id }}");
    // The collector's folder is the only thing this workflow ever uploads.
    expect(workflow.match(/uses: actions\/upload-artifact@/g)).toHaveLength(1);
  });
});

describe("the pull request workflow runs the session tests", () => {
  const workflow = fs
    .readFileSync(
      path.join(repoRoot, ".github", "workflows", "m29-3-7-chapter-editor-release-gate.yml"),
      "utf8"
    )
    .replace(/\r\n/g, "\n");
  const verifyJob = workflow.indexOf("  verify:\n");
  const mariadbJob = workflow.indexOf("  verify-mariadb:\n");

  it("runs the unit-level session regression in both engine jobs", () => {
    const sessionStep =
      /- name: Authentication session, staging gate and safe-evidence regression( \(MariaDB\))?\n(?:\s+[^\n]*\n)+?(\s+server\/e2eStagingAuthSession\.test\.ts\n)/g;
    // Array.from: the unit tsconfig has no `target`, so an iterator cannot be spread.
    const matches = Array.from(workflow.matchAll(sessionStep));
    expect(matches.map(match => match.index?.toString())).toHaveLength(2);
    expect(matches[0].index!).toBeGreaterThan(verifyJob);
    expect(matches[0].index!).toBeLessThan(mariadbJob);
    expect(matches[1].index!).toBeGreaterThan(mariadbJob);
    for (const match of matches) {
      const block = workflow.slice(match.index!, match.index! + 520);
      expect(block).toContain("server/e2eStagingAuthSession.test.ts");
      expect(block).toContain("server/e2eSafeArtifacts.test.ts");
      expect(block).toContain("server/productionStagingReleaseGate.static.test.ts");
      expect(block).toContain("server/previewDeployRegressionGate.static.test.ts");
      expect(block).toContain("pnpm exec vitest run -c vitest.config.ts");
    }
  });

  it("runs the browser session matrix on the production build", () => {
    const build = workflow.indexOf("- name: Production build");
    const chromium = workflow.indexOf("- name: Install Chromium (E2E session matrix)");
    const matrix = workflow.indexOf("- name: E2E authentication session matrix (local production server)");
    expect(build).toBeGreaterThan(-1);
    expect(chromium).toBeGreaterThan(build);
    expect(matrix).toBeGreaterThan(chromium);
    expect(matrix).toBeLessThan(workflow.indexOf("- name: Migration 0060 and diff safety"));
    expect(workflow.slice(matrix, matrix + 160)).toContain(
      "run: node scripts/e2e-local-session-matrix.mjs"
    );
    // The bundle the matrix serves must be built with the same throwaway app id.
    expect(workflow.slice(verifyJob, workflow.indexOf("    services:", verifyJob))).toContain(
      "VITE_APP_ID: ci-e2e-session-matrix"
    );
  });
});

describe("findSecrets recognises what must never be uploaded", () => {
  it("matches a JWT, the session cookie with a value, and a Set-Cookie header", () => {
    expect(findSecrets(`- text: "saved ${JWT}"`)).toEqual(["jwt"]);
    expect(findSecrets(`cookie: ${COOKIE}`)).toEqual(["session-cookie"]);
    expect(findSecrets("Set-Cookie: app_session_id=; Max-Age=0")).toEqual(["set-cookie-header"]);
    expect(findSecrets(`Set-Cookie:${COOKIE}`)).toEqual(["session-cookie", "set-cookie-header"]);
  });

  it("leaves an ordinary ARIA snapshot alone", () => {
    const snapshot = [
      '# Page snapshot',
      '- heading "ตะกร้า" [level=1]',
      '- button "บัญชี" [ref=e12]:',
      '  - text: "Staging Tester"',
      '- text: "เข้าสู่ระบบ"',
      '- paragraph: signed in as user 7',
    ].join("\n");
    expect(findSecrets(snapshot)).toEqual([]);
    // The cookie's name without a value is not a secret.
    expect(findSecrets("app_session_id")).toEqual([]);
    expect(findSecrets("app_session_id=")).toEqual([]);
  });
});

describe("the collector copies only evidence it can vouch for", () => {
  function seed(from: string) {
    write(path.join(from, "auth--cart--a1", "error-context.md"), '# Page snapshot\n- heading "Cart" [level=1]\n');
    write(path.join(from, "auth--cart--a1", "test-failed-1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    write(path.join(from, "auth--cart--a1", "trace.zip"), "PK\u0003\u0004 not a real zip");
    write(path.join(from, "auth--cart--a1", "video.webm"), "not a real video");
    write(path.join(from, "admin--routes--b2", "error-context.md"), `- text: "cookie ${COOKIE}"\n`);
    write(path.join(from, "admin--routes--b2", "test-failed-1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]));
    write(path.join(from, "admin--routes--b2", "network.har"), '{"log":{}}');
    write(path.join(from, "admin--routes--b2", "attachment.json"), '{"anything":"a test attached"}');
    write(path.join(from, "public--home--c3", "nested", "error-context.md"), `- text: "token ${JWT}"\n`);
    write(path.join(from, "public--home--c3", "nested", "shot.jpeg"), Buffer.from([0xff, 0xd8, 0xff]));
  }

  it("copies screenshots and clean snapshots, skips recordings and attachments", () => {
    const dir = tempDir();
    const from = path.join(dir, "test-results", "playwright");
    seed(from);

    const result = collectSafeEvidence({ from, to: "staging-evidence", cwd: dir });

    expect(result.copied).toEqual([
      "admin--routes--b2/test-failed-1.png",
      "auth--cart--a1/error-context.md",
      "auth--cart--a1/test-failed-1.png",
      "public--home--c3/nested/shot.jpeg",
    ]);
    expect(result.removed).toEqual([
      { file: "admin--routes--b2/error-context.md", reasons: ["session-cookie"] },
      { file: "public--home--c3/nested/error-context.md", reasons: ["jwt"] },
    ]);
    expect(result.skipped).toEqual([
      "admin--routes--b2/attachment.json",
      "admin--routes--b2/network.har",
      "auth--cart--a1/trace.zip",
      "auth--cart--a1/video.webm",
    ]);

    const output = path.join(dir, "staging-evidence");
    expect(listFiles(output)).toEqual([
      "INDEX.txt",
      "REMOVED.txt",
      "admin--routes--b2/test-failed-1.png",
      "auth--cart--a1/error-context.md",
      "auth--cart--a1/test-failed-1.png",
      "public--home--c3/nested/shot.jpeg",
    ]);
    expect(fs.readFileSync(path.join(output, "INDEX.txt"), "utf8").startsWith(EVIDENCE_MARKER)).toBe(true);
    const index = fs.readFileSync(path.join(output, "INDEX.txt"), "utf8");
    expect(index).toContain("copied=4 skipped=4 removed=2");
    expect(index).not.toContain(COOKIE);
    const removed = fs.readFileSync(path.join(output, "REMOVED.txt"), "utf8");
    expect(removed).toContain("admin--routes--b2/error-context.md (session-cookie)");
    expect(removed).not.toContain(JWT);
    // Byte-identical copies of what was kept.
    expect(fs.readFileSync(path.join(output, "auth--cart--a1", "test-failed-1.png"))).toEqual(
      fs.readFileSync(path.join(from, "auth--cart--a1", "test-failed-1.png"))
    );
    expect(listFiles(output).filter(file => /\.(zip|webm|har)$/i.test(file))).toEqual([]);
  });

  it("rebuilds its own output directory from scratch", () => {
    const dir = tempDir();
    const from = path.join(dir, "from");
    seed(from);
    collectSafeEvidence({ from, to: "staging-evidence", cwd: dir });
    write(path.join(dir, "staging-evidence", "stale.txt"), "left over");
    const second = collectSafeEvidence({ from, to: "staging-evidence", cwd: dir });
    expect(second.copied).toHaveLength(4);
    expect(fs.existsSync(path.join(dir, "staging-evidence", "stale.txt"))).toBe(false);
  });

  it("is a no-op (with an index) when Playwright produced nothing", () => {
    const dir = tempDir();
    const result = collectSafeEvidence({
      from: path.join(dir, "does-not-exist"),
      to: "staging-evidence",
      cwd: dir,
    });
    expect(result).toMatchObject({ copied: [], skipped: [], removed: [] });
    expect(listFiles(path.join(dir, "staging-evidence"))).toEqual(["INDEX.txt"]);
  });

  it("never wipes a directory that is not its own previous output", () => {
    const dir = tempDir();
    write(path.join(dir, "e2e", "keep.ts"), "export {};");
    expect(() => assertDisposableOutputDir(path.join(dir, "e2e"), dir)).toThrow(
      /not empty and not a previous evidence output/
    );
    expect(fs.readFileSync(path.join(dir, "e2e", "keep.ts"), "utf8")).toBe("export {};");
    expect(() => assertDisposableOutputDir(dir, dir)).toThrow(/single folder name/);
    expect(() => assertDisposableOutputDir(path.join(dir, "a", "b"), dir)).toThrow(
      /single folder name/
    );
    expect(() => assertDisposableOutputDir(path.join(dir, "..", "elsewhere"), dir)).toThrow(
      /single folder name/
    );
  });

  it("isEvidenceFile names the whole allowlist", () => {
    expect(["error-context.md", "a.png", "b.JPG", "c.jpeg"].map(isEvidenceFile)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      ["trace.zip", "v.webm", "n.har", "x.json", "notes.md", "report.html", "y.zip.png.exe"].map(
        isEvidenceFile
      )
    ).toEqual([false, false, false, false, false, false, false]);
  });
});

describe("the collector CLI", () => {
  function run(args: string[], cwd: string) {
    return spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "e2e-safe-evidence.mjs"), ...args],
      { cwd, encoding: "utf8", timeout: 30_000 }
    );
  }

  it("collects into the requested folder and prints a summary", () => {
    const dir = tempDir();
    write(path.join(dir, "test-results", "playwright", "t1", "error-context.md"), '- heading "x"\n');
    write(path.join(dir, "test-results", "playwright", "t1", "trace.zip"), "PK");
    const result = run(["--from", "test-results/playwright", "--to", "staging-evidence"], dir);
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("copied=1 skipped=1 removed=0");
    expect(listFiles(path.join(dir, "staging-evidence"))).toEqual(["INDEX.txt", "t1/error-context.md"]);
  });

  it("accepts --name=value and refuses an output folder it does not own", () => {
    const dir = tempDir();
    write(path.join(dir, "src", "t1", "error-context.md"), '- heading "x"\n');
    write(path.join(dir, "e2e", "keep.ts"), "export {};");
    const refused = run(["--from=src", "--to=e2e"], dir);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/Refusing to overwrite .*e2e/);
    expect(fs.readFileSync(path.join(dir, "e2e", "keep.ts"), "utf8")).toBe("export {};");
  });

  it("explains misuse with exit code 2", () => {
    const dir = tempDir();
    expect(run([], dir).status).toBe(2);
    expect(run(["--from", "src"], dir).status).toBe(2);
    expect(run(["--from", "src", "--to"], dir).status).toBe(2);
    expect(run(["--from", "src", "--to", "out", "--wipe"], dir).status).toBe(2);
  });
});

describe("the CI session matrix refuses anything but the disposable database", () => {
  it("accepts ipenovel_test on loopback and exposes only non-secret fields", () => {
    expect(parseDisposableDatabaseUrl("mysql://root:root@127.0.0.1:3306/ipenovel_test", "DATABASE_URL")).toEqual({
      host: "127.0.0.1",
      port: "3306",
      database: "ipenovel_test",
      password: "root",
    });
    expect(parseDisposableDatabaseUrl("mysql://u:p%40ss@localhost/ipenovel_test", "TEST_DATABASE_URL")).toMatchObject(
      { host: "localhost", port: "", password: "p@ss" }
    );
  });

  it.each([
    ["a production-looking database", "mysql://u:longsecret@db.internal:3306/ipenovel"],
    ["another database name", "mysql://u:longsecret@127.0.0.1:3306/shop"],
    ["a remote host", "mysql://u:longsecret@10.0.0.5:3306/ipenovel_test"],
    ["a lookalike host", "mysql://u:longsecret@127.0.0.1.evil.example:3306/ipenovel_test"],
    ["not a URL", "not a url"],
    ["empty", ""],
    ["unset", undefined],
  ])("refuses %s without echoing credentials", (_label, raw) => {
    expect(() => parseDisposableDatabaseUrl(raw, "DATABASE_URL")).toThrow(/DATABASE_URL/);
    try {
      parseDisposableDatabaseUrl(raw, "DATABASE_URL");
    } catch (error) {
      expect((error as Error).message).not.toContain("longsecret");
    }
  });

  it("redacts every secret it is told about", () => {
    expect(redact("mysql://u:longsecret@h/db jwt=abc123def456 short=x", ["longsecret", "abc123def456", "x", ""])).toBe(
      "mysql://u:<redacted>@h/db jwt=<redacted> short=x"
    );
  });

  it("finds recordings anywhere below a directory and tolerates a missing one", () => {
    const dir = tempDir();
    write(path.join(dir, "a", "trace.zip"), "PK");
    write(path.join(dir, "a", "b", "Video.WEBM"), "v");
    write(path.join(dir, "c", "net.har"), "{}");
    write(path.join(dir, "c", "error-context.md"), "ok");
    expect(findRecordingArtifacts(dir)).toEqual(["a/b/Video.WEBM", "a/trace.zip", "c/net.har"]);
    expect(findRecordingArtifacts(path.join(dir, "missing"))).toEqual([]);
  });
});

describe("the session matrix CLI fails closed before starting anything", () => {
  function run(env: Record<string, string>) {
    return spawnSync(process.execPath, ["scripts/e2e-local-session-matrix.mjs"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, ...env },
    });
  }

  it("refuses a database that is not the disposable one, and says so without credentials", () => {
    const result = run({
      DATABASE_URL: "mysql://root:longsecret@db.internal:3306/shop",
      TEST_DATABASE_URL: "mysql://root:longsecret@db.internal:3306/shop",
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/DATABASE_URL must point at/);
    expect(result.stderr).not.toContain("longsecret");
    expect(result.stdout).not.toMatch(/server ready|PASS/);
  });

  it("refuses when the two URLs describe different databases", () => {
    const result = run({
      DATABASE_URL: "mysql://root:root@127.0.0.1:3306/ipenovel_test",
      TEST_DATABASE_URL: "mysql://root:other@127.0.0.1:3307/ipenovel_test",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/same disposable database/);
  });
});
