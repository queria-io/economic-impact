import "./sdb.config.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { release } from "./fdl-source.ts";

const url = "https://example.org/shop/";
const commit = "01a2ca06-4485-75cc-abb7-ba50cafa2322";
const created = "2026-12-31T02:55:38Z";
for (const old of [false, true]) {
  test(old ? "legacy commit" : "current commit", async (t) => {
    const path = old ? `commits/${commit}.json` : `datapackage-${commit}.json`;
    const body = JSON.stringify({
      $schema:
        "https://fdl.queria.io/" +
        (old ? "profiles/2/datapackage.json" : "schemas/v2/manifest.json"),
      name: "shop",
      "fdl:commit": commit,
      created,
      resources: [],
    });
    const entry = {
      path,
      "fdl:commit": commit,
      "fdl:version": "1.0.0",
      hash: "sha256:" + createHash("sha256").update(body).digest("hex"),
    };
    let descriptor = body;
    t.mock.method(globalThis, "fetch", async (target) => {
      if (target === url + "datapackage.json") return Response.json({ resources: [entry] });
      assert.equal(target, url + path);
      return new Response(descriptor);
    });
    assert.deepEqual(await release(url), { commit, created, catalogUrl: url + "rest/" + commit });
    descriptor += " ";
    await assert.rejects(release(url), /SHA-256/);
    entry["fdl:withdrawn"] = "removed";
    await assert.rejects(release(url), /withdrawn/);
    delete entry["fdl:withdrawn"];
    entry["fdl:expired"] = created;
    await assert.rejects(release(url), /expired/);
  });
}
