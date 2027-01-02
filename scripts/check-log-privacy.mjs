import assert from "node:assert/strict";
import { unstable_readConfig } from "wrangler";
for (const env of [undefined, "stg"]) {
  const { observability } = unstable_readConfig({ config: "wrangler.jsonc", env });
  assert.equal(observability.redact_query_string, true);
  assert.equal(observability.logs.invocation_logs, false);
}
