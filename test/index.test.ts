import { describe, expect, it } from "vitest";

import { makeApp } from "../src/index";
import type { TableInfo } from "../src/source";
import { model } from "./model";

const TABLE: TableInfo = {
  table_id: "national_2020_2",
  kind: "national",
  series: null,
  year: 2020,
  price: "nominal",
  real_base_year: null,
  classification: "試験（2部門）",
  sector_count: 2,
  title: "試験の表",
  source_url: null,
};

const app = makeApp(async () => ({
  version: "io_tables-20261202-test",
  tables: async () => [TABLE],
  model: async (id) => (id === TABLE.table_id ? model : null),
}));
const env = { DATASET: "queria/io_tables" };
const get = (path: string) => app.request(path, {}, env);
const post = (path: string, body: unknown) =>
  app.request(
    path,
    { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
    env,
  );

describe("API", () => {
  it("表の一覧を年と種類で絞る", async () => {
    const body = (await (await get("/v1/tables?year=2020")).json()) as {
      tables: TableInfo[];
      source: { attribution: string };
    };
    expect(body.tables.map((t) => t.table_id)).toEqual(["national_2020_2"]);
    expect(body.source.attribution).toBe("総務省ほか「産業連関表」を加工して作成");
    const none = (await (await get("/v1/tables?kind=extended")).json()) as { tables: unknown[] };
    expect(none.tables).toEqual([]);
  });

  it("表の部門を返し、無い表は 404", async () => {
    const body = (await (await get("/v1/tables/national_2020_2")).json()) as {
      sectors: { code: string }[];
    };
    expect(body.sectors.map((s) => s.code)).toEqual(["01", "02"]);
    expect((await get("/v1/tables/nope")).status).toBe(404);
  });

  it("経済波及効果を返す", async () => {
    const res = await post("/v1/impact", {
      table_id: "national_2020_2",
      demand: [{ sector: "01", amount: 100 }],
      consumption_rate: 0.7,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      direct: { output: number };
      second_indirect: { output: number } | null;
      sectors: unknown[];
      table: TableInfo;
    };
    expect(body.direct.output).toBe(80);
    expect(body.second_indirect!.output).toBeGreaterThan(0);
    expect(body.sectors).toHaveLength(2);
    expect(body.table.table_id).toBe("national_2020_2");
  });

  it("未定義のクエリパラメータを拒否する", async () => {
    const res = await get("/v1/tables?yaer=2020");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "invalid_request", message: "Unknown parameter: yaer" },
    });
  });

  it("demand の要素に未定義のキーがあれば拒否する", async () => {
    const res = await post("/v1/impact", {
      table_id: TABLE.table_id,
      demand: [{ sector: "01", amount: 100, unit: "JPY" }],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "invalid_request", message: "Unknown parameter: unit" },
    });
  });

  it.each(["application/x-www-form-urlencoded", "text/plain"])(
    "Content-Type が JSON でない本文は 400 で断る (%s)",
    async (type) => {
      const body = JSON.stringify({
        table_id: TABLE.table_id,
        demand: [{ sector: "01", amount: 1 }],
      });
      const init = { method: "POST", body, headers: { "Content-Type": type } };
      const res = await app.request("/v1/impact", init, env);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: {
          code: "invalid_request",
          message: "Send the request body with Content-Type: application/json",
        },
      });
    },
  );

  it("入力の誤りは invalid_request で返す", async () => {
    const unknown = await post("/v1/impact", {
      table_id: "national_2020_2",
      demand: [{ sector: "99", amount: 1 }],
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({
      error: { code: "invalid_request", message: "Sector code 99 is not in this table" },
    });
    const bad = await post("/v1/impact", { table_id: "national_2020_2", demand: [] });
    expect(bad.status).toBe(400);
    expect((await get("/v1/impact")).status).toBe(405);
    const malformed = await app.request(
      "/v1/impact",
      { method: "POST", body: "{", headers: { "Content-Type": "application/json" } },
      env,
    );
    expect(malformed.status).toBe(400);
    expect((await app.request("/v1/impact", { method: "POST" }, env)).status).toBe(400);
  });
});
