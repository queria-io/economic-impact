// 産業連関表の読み口。sdb build が io_tables データセットから作った索引 (sdb.config.ts) を、Worker の静的アセットから読む
import { createClient, loadManifest, type Manifest } from "static-db-builder/client";

import { Unavailable } from "./api/errors";
import { completed } from "./completed";
import type { Model } from "./impact";
import { type Rows, search } from "./sdb.generated";

export { Unavailable };

/** 表の一覧の 1 行 (japan.tables のうち、逆行列係数のある表) */
export type TableInfo = Omit<Rows["tables"], "kind" | "price" | "source_url"> & {
  kind: "national" | "linked" | "extended";
  price: "nominal" | "real";
  source_url: string | null;
};

/** 表 ID からモデルを引く。無い表は null */
export type Data = {
  version: string;
  tables: () => Promise<TableInfo[]>;
  model: (tableId: string) => Promise<Model | null>;
};

/** 索引のファイルを読む。無いファイルは null */
export type Files = (path: string) => Promise<ArrayBuffer | null>;

/** 静的アセットから読む */
export const assetFiles =
  (assets: Fetcher): Files =>
  async (path) => {
    const response = await assets.fetch(`https://assets.local/${path}`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Unavailable(`${path}: HTTP ${response.status}`);
    return response.arrayBuffer();
  };

/** 応答に載せるバージョン (io_tables-日付-ID の頭 8 桁) */
const versionName = (m: Manifest): string =>
  `io_tables-${(m.sourceCreatedAt ?? "").slice(0, 10).replaceAll("-", "")}-${m.sourceVersion.slice(0, 8)}`;

/** 決まった値のどれか。知らない値はデータの形が変わったものとして止める */
const oneOf = <T extends string>(v: string, values: readonly T[]): T => {
  const found = values.find((x) => x === v);
  if (found === undefined) throw new Unavailable(`Unknown value ${v}`);
  return found;
};

const toTableInfo = (r: Rows["tables"]): TableInfo => ({
  ...r,
  kind: oneOf(r.kind, ["national", "linked", "extended"]),
  price: oneOf(r.price, ["nominal", "real"]),
});

/** 欠けてはいけない値 */
const present = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Unavailable("Missing coefficient");
  return v;
};

/** 逆行列係数が全部そろわない表は作らない */
export const toModel = (r: Rows["models"]): Model => {
  const n = r.codes.length;
  if (r.inverse.length !== n * n)
    throw new Unavailable(`${r.inverse.length} inverse coefficients (expected ${n * n})`);
  return {
    sectors: r.codes.map((code, i) => ({
      code: present(code),
      name: present(r.names[i]),
      import_coefficient: present(r.import_coefficients[i]),
      value_added_ratio: present(r.value_added_ratios[i]),
      compensation_ratio: r.compensation_ratios[i] ?? null,
      household_consumption_share: r.household_consumption_shares[i] ?? null,
    })),
    inverse: Float64Array.from(r.inverse, present),
  };
};

/** 索引に 1 つだけの値 (目録と表の一覧) を覚えるときのキー */
const INDEX = "index";

/** 索引の読み口。索引は Worker と一緒にデプロイするので、読んだ値は isolate の中で覚えておく */
export const openData = (files: Files) => {
  const manifest = completed(() => loadManifest(search, { files }));
  // 読みかけのファイルをリクエストをまたいで待たないよう、クライアントは読むたびに作る
  const client = async () => createClient(search, { files, manifest: await manifest(INDEX) });
  const tables = completed(async () => (await (await client()).tables.all()).map(toTableInfo));
  // 190 部門の表で逆行列係数は 36,100 個 (Float64Array で 290 KB)。isolate に 20 表まで覚える
  const model = completed(async (tableId: string) => {
    const [row] = await (await client()).models.byTable(tableId);
    return row ? toModel(row) : null;
  }, 20);
  return async (): Promise<Data> => ({
    version: versionName(await manifest(INDEX)),
    tables: () => tables(INDEX),
    model,
  });
};
