// SDB's built-in FDL source uses the old /duckdb entry point. Only the build
// needs this adapter. DuckDB reads the pinned Iceberg tables, including deletes.
import { createHash } from "node:crypto";
import { resolve } from "@queria-io/fdl";
import { describeSource, type SourcePlugin, type SourceTable } from "static-db-builder/build";

export async function release(url: string, version?: string) {
  const root = new URL(url.endsWith("/") ? url : url + "/").href;
  const legacy = new Set<string>();
  const dataset = await resolve(root, {
    version,
    async fetch(target, init) {
      const response = await fetch(target, init);
      if (target === root + "datapackage.json" && response.ok) {
        const list = JSON.parse(await response.clone().text());
        for (const entry of list.resources) {
          const commit = entry["fdl:commit"];
          if (entry.path === `commits/${commit}.json`) legacy.add(commit);
        }
      }
      return response;
    },
  });
  const { commit, catalogUrl } = dataset;
  if (!legacy.has(commit))
    return { commit, catalogUrl, created: (await dataset.describe()).created };

  // alpha.8 uses both a different path and a different schema. Verify the
  // original bytes before taking its creation date. Never follow arbitrary paths.
  const response = await fetch(root + "commits/" + commit + ".json", { redirect: "error" });
  if (!response.ok) throw Error("Missing legacy FDL manifest");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== dataset.hash)
    throw Error("FDL manifest SHA-256 mismatch");
  const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  if (
    doc["fdl:commit"] !== commit ||
    (dataset.id !== undefined && (doc.id ?? doc["fdl:id"]) !== dataset.id) ||
    ![
      "https://fdl.queria.io/profiles/2/datapackage.json",
      "https://fdl.queria.io/schemas/v2/manifest.json",
    ].includes(doc.$schema) ||
    typeof doc.created !== "string" ||
    !Array.isArray(doc.resources) ||
    "fdl:expired" in doc ||
    "fdl:withdrawn" in doc
  )
    throw Error("Invalid legacy FDL manifest");
  return { commit, catalogUrl, created: doc.created };
}

export function fdl(
  url: string,
  { schema, version }: { schema: string; version?: string },
): SourcePlugin {
  return {
    async snapshot({ db, table, requested }) {
      if (!table || !/^[A-Za-z_]\w*$/.test(schema)) throw Error("Invalid FDL source");
      const { commit, catalogUrl, created } = await release(url, version);
      await db.run("INSTALL iceberg; LOAD iceberg; INSTALL httpfs; LOAD httpfs");
      await db.run(
        `ATTACH 'sdb_source' AS sdb_source (TYPE iceberg, ENDPOINT '${catalogUrl.replaceAll("'", "''")}', AUTHORIZATION_TYPE 'none', ACCESS_DELEGATION_MODE 'none')`,
      );
      const result = await db.runAndReadAll(
        `SELECT table_name, table_type FROM information_schema.tables WHERE table_catalog='sdb_source' AND table_schema='${schema}'`,
      );
      const available = new Map(result.getRows().map(([name, kind]) => [String(name), kind]));
      const tables: Record<string, SourceTable> = Object.create(null);
      for (const name of new Set([table, ...requested])) {
        if (!available.has(name)) continue;
        const relation = `sdb_source."${schema}"."${name.replaceAll('"', '""')}"`;
        tables[name] = {
          relation,
          schema: await describeSource(db, relation),
          stored: available.get(name) === "BASE TABLE",
        };
      }
      return { primary: table, version: commit, createdAt: created, tables };
    },
  };
}
