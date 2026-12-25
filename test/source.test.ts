import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProject, describeSource, type SourcePlugin } from "static-db-builder/build";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import config, { withModels } from "../sdb.config";
import { type Files, openData, toModel, Unavailable } from "../src/source";
import { model } from "./model";

const [a, b] = model.sectors;
const inverse = [...model.inverse].map(
  (open, k) =>
    `('t2', '${["01", "02"][Math.floor(k / 2)]}', '${["01", "02"][k % 2]}', ${open}::double)`,
);
const row = (s: typeof a) =>
  `('t2', '${s!.code}', '${s!.name}', ${[s!.import_coefficient, s!.value_added_ratio, s!.compensation_ratio, s!.household_consumption_share].map((x) => `${x}::double`).join(", ")})`;

/** io_tables の japan と同じ名前と型の小さな表。行は部門の順と逆に入れる */
const fixture: SourcePlugin = {
  async snapshot({ db }) {
    const statements = {
      tables: `select *, null::varchar as series, 2020::integer as year, 'nominal' as price, null::integer as real_base_year,
        '試験' as classification, 2::integer as sector_count, '試験の表' as title, 'https://example.com/' as source_url
        from (values ('t2', 'national', 'producer'), ('no_coefficients', 'national', 'producer')) as t(table_id, kind, price_basis)`,
      multipliers_by_sector: `select * from (values ${row(b)}, ${row(a)})
        as t(table_id, code, name, import_coefficient, value_added_ratio, compensation_ratio, household_consumption_share)`,
      leontief_inverse_coefficients: `select * from (values ${inverse.toReversed().join(", ")}) as t(table_id, row_code, col_code, open)`,
      sectors: `select * from (values ('t2', '01', 'col', 1), ('t2', '02', 'col', 2), ('t2', '01', 'row', 1), ('t2', '02', 'row', 2))
        as t(table_id, code, side, position)`,
    };
    const tables = Object.fromEntries(
      await Promise.all(
        Object.entries(statements).map(async ([name, sql]) => {
          await db.run(`create table "${name}" as ${sql}`);
          return [name, { relation: `"${name}"`, schema: await describeSource(db, `"${name}"`) }];
        }),
      ),
    );
    return {
      version: "01a25ae1-a9bf-7bbd-ae8f-c5839193346a",
      createdAt: "2026-12-09T12:57:48Z",
      primary: "tables",
      tables,
    };
  },
};

describe("sdb.config.ts の索引", () => {
  let root: string;
  let files: Files;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "economic-impact-"));
    await buildProject({
      ...config,
      source: withModels(fixture),
      host: { ...config.host, directory: join(root, "data") },
      output: join(root, "sdb.generated.ts"),
    });
    files = async (path) => new Uint8Array(await readFile(join(root, path))).buffer;
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("係数のある表だけを一覧にし、部門の順の行列にする", async () => {
    const data = await openData(files)();
    expect(data.version).toBe("io_tables-20261209-01a25ae1");
    expect((await data.tables()).map((t) => t.table_id)).toEqual(["t2"]);
    expect(await data.model("t2")).toEqual(model);
  });

  it("読んだ表は覚えておく", async () => {
    const read: string[] = [];
    const open = openData((path) => (read.push(path), files(path)));
    await (await open()).model("t2");
    const once = read.length;
    await (await open()).model("t2");
    expect(read.length).toBe(once);
  });

  it("逆行列係数が欠けた表は読めないものとして止める", () => {
    const row = {
      table_id: "t2",
      codes: ["01"],
      names: ["農業"],
      import_coefficients: [0],
      value_added_ratios: [0],
      compensation_ratios: [null],
      household_consumption_shares: [null],
    };
    expect(() => toModel({ ...row, inverse: [] })).toThrow(Unavailable);
    expect(() => toModel({ ...row, inverse: [null] })).toThrow(Unavailable);
    expect(toModel({ ...row, inverse: [1] }).inverse).toEqual(Float64Array.of(1));
  });
});
