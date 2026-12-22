// 経済波及効果 API。産業連関表の逆行列係数 (Queria の io_tables) から、最終需要の増加が生む生産・粗付加価値・
// 雇用者所得の増加を返す (README.md)。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, z } from "@hono/zod-openapi";
import { type ApiBindings, apiApp, ErrorSchema, reject, waitUntilOf } from "./api/app";
import { dataOriginOf } from "./api/dataset";
import { Unavailable } from "./api/errors";
import { cacheApiFooterCache } from "@queria-io/fdl";
import type { Context } from "hono";

import { impact } from "./impact";
import { type Data, loadData, type TableInfo } from "./source";

export type Env = ApiBindings & {
  /** 産業連関表のデータセット (handle/name)。data.queria.io/datasets/<DATASET>/ から読む */
  DATASET: string;
  /** データを写した自分の R2 バケット (セルフホスト)。datasets/<データセット>/ の下に置く。あれば data.queria.io を読まない */
  DATA?: R2Bucket;
  /** Queria の API トークン (任意、secret)。DATA も DATA_GATEWAY も無いときに名乗り、data.queria.io の上限をトークンごとにする */
  QUERIA_TOKEN?: string;
  /** data.queria.io (Queria の data-gateway)。無ければふつうの fetch で読む */
  DATA_GATEWAY?: Fetcher;
};

const API_VERSION = "0.1.0";
const RATE_LIMIT = "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回まで";

/** 表の種類ごとの出典の表示 */
const ATTRIBUTION: Record<string, string> = {
  national: "総務省ほか「産業連関表」を加工して作成",
  linked: "総務省ほか「接続産業連関表」を加工して作成",
  extended: "経済産業省「延長産業連関表」を加工して作成",
};

const sourceOf = (dataset: string, version: string, tables: readonly TableInfo[]) => ({
  dataset,
  version,
  attribution: [
    ...new Set(tables.map((t) => ATTRIBUTION[t.kind]).filter((a) => a !== undefined)),
  ].join(" / "),
});

/** データを読む。テストでは手元の値を渡す。waitUntil にはリクエストのあとも続ける処理を渡す */
export type Load = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<Data>;

const fromQueria: Load = (env, waitUntil) =>
  loadData(
    env.DATASET,
    dataOriginOf(env),
    cacheApiFooterCache(
      caches.default,
      `https://fdl.invalid/footer/${encodeURIComponent(env.DATASET)}/`,
    ),
    waitUntil,
  );

export const makeApp = (load: Load) => {
  const data = async (c: Context<{ Bindings: Env }>) => {
    try {
      return await load(c.env, waitUntilOf(c));
    } catch (e) {
      throw new Unavailable("cannot read the data", { cause: e });
    }
  };
  // エラーの形・CORS・API キーの照合 (/v1/*) は src/api/app.ts。計算できない入力は ImpactError (invalid_request)
  const app = apiApp<{ Bindings: Env }>("economic-impact");

  const Source = z
    .object({
      dataset: z.string(),
      version: z.string().openapi({ description: "答えに使ったデータのバージョン" }),
      attribution: z.string().openapi({
        description: "出典の表示 (複数は「 / 」でつなぐ)。結果を公開するときは一緒に表示する",
      }),
    })
    .openapi("Source");

  const Table = z
    .object({
      table_id: z.string().openapi({ example: "national_2020_37" }),
      kind: z.enum(["national", "linked", "extended"]).openapi({
        description:
          "national は 5 年ごとの産業連関表、linked は接続産業連関表、extended は経済産業省の延長産業連関表",
      }),
      series: z.string().nullable().openapi({
        description: "接続表の 3 時点 (2005-2011-2015 など) か、延長表の基準年。産業連関表は null",
      }),
      year: z.number().int().openapi({ description: "対象年", example: 2020 }),
      price: z.enum(["nominal", "real"]).openapi({ description: "名目・実質" }),
      real_base_year: z.number().int().nullable().openapi({ description: "実質の表の価格の年" }),
      classification: z.string().openapi({ example: "統合大分類（37部門）" }),
      sector_count: z.number().int().openapi({ description: "内生部門の数", example: 37 }),
      title: z.string(),
      source_url: z.string().nullable().openapi({ description: "出典の URL" }),
    })
    .openapi("Table");

  const Sector = z
    .object({
      code: z.string().openapi({ description: "部門コード。表ごとに違う", example: "11" }),
      name: z.string().openapi({ example: "飲食料品" }),
      import_coefficient: z.number().openapi({ description: "輸入係数" }),
      value_added_ratio: z.number().openapi({ description: "粗付加価値率" }),
      compensation_ratio: z
        .number()
        .nullable()
        .openapi({ description: "雇用者所得率。古い表で無いときは null" }),
      household_consumption_share: z.number().nullable().openapi({
        description: "民間消費支出の構成比 (表で合計すると 1)。古い表で無いときは null",
      }),
    })
    .openapi("Sector");

  const errors = (codes: (400 | 404 | 429 | 500)[]) =>
    Object.fromEntries(
      [...codes, ...([401, 403] as const)].map((code) => [
        code,
        {
          content: { "application/json": { schema: ErrorSchema } },
          description: {
            400: "パラメータが不正 (unknown parameters を含む)、またはその表では計算できない",
            401: "API キーが正しくない (invalid_key)",
            403: "キーが止められている (key_suspended) か、キーに登録していない Origin から呼んだ (origin_not_allowed)",
            404: "その ID の表が無い",
            429: `リクエストの回数が上限 (${RATE_LIMIT}) を超えた`,
            500: "データを読めない",
          }[code],
        },
      ]),
    );

  const tablesRoute = createRoute({
    method: "get",
    path: "/v1/tables",
    summary: "計算に使える産業連関表の一覧を返す",
    description:
      "逆行列係数のある表 (生産者価格評価で、行と列の部門が同じ表) を返す。kind・year で絞る。地域の表は無く、全国の表だけ",
    request: {
      query: z.object({
        kind: z.enum(["national", "linked", "extended"]).optional(),
        year: z
          .string()
          .regex(/^\d{4}$/)
          .transform(Number)
          .optional()
          .openapi({
            param: { name: "year", in: "query" },
            type: "integer",
            example: 2020,
          } as never),
      }),
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({ tables: z.array(Table), source: Source }).openapi("TablesResponse"),
          },
        },
        description: "表 ID の順",
      },
      ...errors([400, 429, 500]),
    },
  });

  app.openapi(tablesRoute, async (c) => {
    const { kind, year } = c.req.valid("query");
    const d = await data(c);
    const tables = (await d.tables()).filter(
      (t) => (kind === undefined || t.kind === kind) && (year === undefined || t.year === year),
    );
    return c.json({ tables, source: sourceOf(c.env.DATASET, d.version, tables) }, 200, {
      "Cache-Control": "public, max-age=3600",
    });
  });

  const tableId = z
    .string()
    .min(1)
    .max(100)
    .openapi({ param: { name: "table_id", in: "path" }, example: "national_2020_37" } as never);

  const tableRoute = createRoute({
    method: "get",
    path: "/v1/tables/{table_id}",
    summary: "表の部門と係数を返す",
    description: "/v1/impact の demand に渡す部門コードと、計算に使う部門ごとの係数を返す",
    request: { params: z.object({ table_id: tableId }) },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z
              .object({ table: Table, sectors: z.array(Sector), source: Source })
              .openapi("TableResponse"),
          },
        },
        description: "部門は表の中の順",
      },
      ...errors([400, 404, 429, 500]),
    },
  });

  const find = async (d: Data, id: string) => {
    const table = (await d.tables()).find((t) => t.table_id === id);
    const model = table ? await d.model(id) : null;
    return table && model ? { table, model } : null;
  };

  app.openapi(tableRoute, async (c) => {
    const d = await data(c);
    const found = await find(d, c.req.valid("param").table_id);
    if (!found) return reject("not_found", "No table has this ID");
    return c.json(
      {
        table: found.table,
        sectors: found.model.sectors,
        source: sourceOf(c.env.DATASET, d.version, [found.table]),
      },
      200,
      { "Cache-Control": "public, max-age=3600" },
    );
  });

  const Effect = z
    .object({
      output: z.number().openapi({ description: "生産の増加" }),
      value_added: z.number().openapi({ description: "粗付加価値の増加" }),
      compensation: z
        .number()
        .nullable()
        .openapi({ description: "雇用者所得の増加。表に雇用者所得率が無いときは null" }),
    })
    .openapi("Effect");

  const impactRoute = createRoute({
    method: "post",
    path: "/v1/impact",
    summary: "最終需要の増加から経済波及効果を計算する",
    description: [
      "部門ごとの最終需要の増加 (生産者価格) から、直接効果・1 次波及効果・2 次波及効果と、その合計 (総合効果) の生産・粗付加価値・雇用者所得の増加を返す。金額の単位は demand の amount と同じ。",
      "直接効果は需要のうち国内で生産される分 (1 - 輸入係数) × 需要。domestic を true にすると、需要をすべて国内で生産される分とみなす。1 次波及効果は逆行列係数 [I-(I-M)A]^-1 × 直接効果 から直接効果を引いた分。",
      "consumption_rate (消費転換係数) を渡すと、1 次までに増えた雇用者所得 × consumption_rate を民間消費支出の構成比で部門に配り、そこから生まれる生産を 2 次波及効果として足す。渡さないと 2 次波及効果は null。",
      "全国の表なので、地域 (都道府県・市区町村) の中だけの効果ではなく、国内全体の効果になる。雇用者数の増加は返さない。",
    ].join("\n\n"),
    request: {
      body: {
        required: true,
        content: {
          "application/json": {
            schema: z
              .object({
                table_id: z.string().min(1).max(100).openapi({ example: "national_2020_37" }),
                demand: z
                  .array(
                    z.object({
                      sector: z
                        .string()
                        .min(1)
                        .max(20)
                        .openapi({ description: "部門コード", example: "11" }),
                      amount: z.number().finite().min(-1e15).max(1e15).openapi({ example: 10000 }),
                    }),
                  )
                  .min(1)
                  .max(500),
                consumption_rate: z.number().min(0).max(1).optional().openapi({
                  description:
                    "消費転換係数 (雇用者所得の増加のうち消費に回る割合)。総務省「家計調査」の平均消費性向がよく使われる",
                  example: 0.7,
                }),
                domestic: z.boolean().optional().openapi({
                  description:
                    "true のとき、需要をすべて国内で生産される分とみなし、輸入係数を掛けない。既定は false",
                }),
              })
              .openapi("ImpactRequest"),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z
              .object({
                table: Table,
                demand: z.number().openapi({ description: "最終需要の増加の合計" }),
                direct: Effect,
                first_indirect: Effect,
                second_indirect: Effect.nullable(),
                total: Effect,
                multiplier: z
                  .number()
                  .nullable()
                  .openapi({ description: "総合効果の生産 ÷ 最終需要の増加の合計 (波及倍率)" }),
                sectors: z
                  .array(
                    z.object({
                      code: z.string(),
                      name: z.string(),
                      direct: z.number(),
                      first_indirect: z.number(),
                      second_indirect: z.number().nullable(),
                      total: z.number(),
                    }),
                  )
                  .openapi({ description: "部門ごとの生産の増加。表の中の順" }),
                source: Source,
              })
              .openapi("ImpactResponse"),
          },
        },
        description: "経済波及効果",
      },
      ...errors([400, 404, 429, 500]),
    },
  });

  app.openapi(impactRoute, async (c) => {
    const body = c.req.valid("json");
    const d = await data(c);
    const found = await find(d, body.table_id);
    if (!found) return reject("not_found", "No table has this ID");
    const result = impact(
      found.model,
      body.demand.map((x) => ({ code: x.sector, amount: x.amount })),
      { consumptionRate: body.consumption_rate, domestic: body.domestic },
    );
    return c.json(
      { table: found.table, ...result, source: sourceOf(c.env.DATASET, d.version, [found.table]) },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKeyQuery", {
    type: "apiKey",
    in: "query",
    name: "key",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKeyBearer", {
    type: "http",
    scheme: "bearer",
  });
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    security: [{ ApiKeyBearer: [] }, { ApiKeyQuery: [] }],
    info: {
      title: "Queria Economic Impact",
      version: API_VERSION,
      description: [
        "産業連関表の逆行列係数から、最終需要の増加 (イベントの開催・施設の建設・観光客の消費など) が生む生産・粗付加価値・雇用者所得の増加 (経済波及効果) を計算する API。表は総務省ほかの産業連関表・接続産業連関表と経済産業省の延長産業連関表 (全国)。",
        [
          "- `GET /v1/tables`: 計算に使える表の一覧を返す",
          "- `GET /v1/tables/{table_id}`: 表の部門と係数を返す",
          "- `POST /v1/impact`: 最終需要の増加から経済波及効果を計算する",
        ].join("\n"),
        "API キーを `Authorization: Bearer` で渡す (`key` のクエリは Origin を登録したブラウザ用のキーだけ)。キーは [queria.io](https://queria.io/settings/developer-keys) でログインして発行する。",
        `呼び出しの回数の上限は、${RATE_LIMIT}。無料のキーで結果を公開するときは \`source.attribution\` の出典も表示する。`,
        "`info.version` はセマンティックバージョニングで付ける。1.0.0 より前は互換性を約束しない。",
      ].join("\n\n"),
    },
  });

  const DOCS_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Queria Economic Impact API</title>
</head>
<body>
<script id="api-reference" data-url="/openapi.json"></script>
<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.74.0"></script>
</body>
</html>`;

  app.get("/", (c) => c.redirect("/docs", 302));
  app.get("/docs", (c) => c.html(DOCS_HTML, 200, { "Cache-Control": "public, max-age=3600" }));

  for (const [path, allow] of [
    ["/v1/tables", "GET"],
    ["/v1/tables/:table_id", "GET"],
    ["/v1/impact", "POST"],
  ] as const) {
    app.all(path, () => reject("method_not_allowed", `Use ${allow}`, { Allow: allow }));
  }

  return app;
};

export default makeApp(fromQueria);
