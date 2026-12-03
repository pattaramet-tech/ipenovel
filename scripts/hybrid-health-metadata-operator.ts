import { runOperator } from "./hybrid-health-metadata-operator-core";
try {
  const result=await runOperator(process.env,process.argv.slice(2));
  console.log(JSON.stringify(result));
} catch {
  // mysql2 errors can carry raw SQL, connection details and parameters.
  // Never print driver errors, credentials, or raw content.
  console.error("HH_OPERATOR_FAILED: verify environment, approved identity, schema, budget and checkpoint before retry");
  process.exitCode=1;
}
