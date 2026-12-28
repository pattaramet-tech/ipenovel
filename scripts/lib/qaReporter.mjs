import { JsonReporter } from "vitest/reporters";

// Vitest 2.1 JSON flattens suites. An inner beforeAll can fail without
// setting file.message, even alongside a known assertion failure.
function hookFailed(suite) {
  return suite.result?.errors?.length > 0 ||
    Object.values(suite.result?.hooks ?? {}).includes("fail") ||
    suite.tasks.some(task => task.type === "suite" && hookFailed(task));
}

export default class QaReporter extends JsonReporter {
  async onFinished(files = [], errors = []) {
    this.failures = files.map(hookFailed);
    this.unhandled = errors.length;
    await super.onFinished(files);
  }

  async writeReport(json) {
    const report = JSON.parse(json);
    report.qaUnhandled = this.unhandled;
    report.testResults.forEach((file, i) => {
      file.qaSuiteError = this.failures[i];
      // Never put raw hooks, stack traces, environment or arbitrary test
      // metadata on disk, even in the temporary intermediate file.
      file.message = file.qaSuiteError ? "suite setup or teardown failed" : "";
      for (const test of file.assertionResults) {
        test.failureMessages = [];
        test.meta = { qaAssertions: test.meta?.qaAssertions };
      }
    });
    delete report.snapshot;
    await super.writeReport(JSON.stringify(report));
  }
}
