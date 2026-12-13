// データの置き場。Queria の io_tables データセット (FDL のリポジトリ) の refs/heads/main が指すバージョンの
// Parquet を、data.queria.io から HTTP の Range で読む。Sync で main が進めば、デプロイなしで読む先が切り替わる。
// leontief_inverse_coefficients と multipliers_by_sector は表 ID の順に並べてあり、行グループの最小・最大で 1 つの表の行だけを読む
import {
  type FooterCache,
  type HttpOptions,
  httpStore,
  r2Store,
  openParquet,
  openRef,
  type ParquetFile,
  readRows,
  readWhere,
  type Ref,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl";

import { Unavailable } from "@queria-io/api-kit";
import type { Model, Sector } from "./impact";

export { Unavailable };

/** 読む表。FDL では右の名前 (スキーマ.表) で引く */
export const TABLES = {
  tables: "japan.tables",
  multipliers: "japan.multipliers_by_sector",
  inverse: "japan.leontief_inverse_coefficients",
} as const;

/** 表の一覧の 1 行 (japan.tables のうち、逆行列係数のある表) */
export type TableInfo = {
  table_id: string;
  kind: "national" | "linked" | "extended";
  series: string | null;
  year: number;
  price: "nominal" | "real";
  real_base_year: number | null;
  classification: string;
  sector_count: number;
  title: string;
  source_url: string | null;
};

/** 表 ID からモデルを引く。無い表は null */
export type Data = {
  version: string;
  tables: () => Promise<TableInfo[]>;
  model: (tableId: string) => Promise<Model | null>;
};

/** 応答に載せるバージョン (io_tables-日付-ID の頭 8 桁) */
export const versionName = (v: Version): string =>
  `io_tables-${v.record.created_at.slice(0, 10).replaceAll("-", "")}-${v.record.id.slice(0, 8)}`;

/** 開いた結果を覚える。失敗は覚えず、次に呼ばれたときに開き直す。覚える数は max まで (古いものから捨てる) */
const once = <K, T>(open: (key: K) => Promise<T>, max = Infinity): ((key: K) => Promise<T>) => {
  const kept = new Map<K, Promise<T>>();
  return (key) => {
    const hit = kept.get(key);
    if (hit) return hit;
    const value = open(key);
    kept.set(key, value);
    if (kept.size > max) kept.delete(kept.keys().next().value as K);
    // 追い出したあとに失敗したものが、同じ鍵で開き直したものを消さないようにする
    value.catch(() => {
      if (kept.get(key) === value) kept.delete(key);
    });
    return value;
  };
};

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** 決まった値のどれか。知らない値はデータの形が変わったものとして止める */
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T => {
  const found = values.find((x) => x === v);
  if (found === undefined) throw new Unavailable(`Unknown value ${String(v)}`);
  return found;
};

/** BigInt を含む行を数にする (Parquet の INTEGER は number、BIGINT は bigint で来る) */
export const toTableInfo = (r: Record<string, unknown>): TableInfo => ({
  table_id: String(r.table_id),
  kind: oneOf(r.kind, ["national", "linked", "extended"] as const),
  series: (r.series as string | null) ?? null,
  year: num(r.year),
  price: oneOf(r.price, ["nominal", "real"] as const),
  real_base_year: numOrNull(r.real_base_year),
  classification: String(r.classification),
  sector_count: num(r.sector_count),
  title: String(r.title),
  source_url: (r.source_url as string | null) ?? null,
});

/** multipliers_by_sector の行。雇用者所得率と民間消費支出の構成比は、列を足す前のバージョンでは無い */
export const toSector = (r: Record<string, unknown>): Sector => ({
  code: String(r.code),
  name: String(r.name),
  import_coefficient: num(r.import_coefficient),
  value_added_ratio: num(r.value_added_ratio),
  compensation_ratio: numOrNull(r.compensation_ratio),
  household_consumption_share: numOrNull(r.household_consumption_share),
});

/**
 * 部門と逆行列係数の行からモデルを作る。部門の並びは sectors の順 (データセットでは表の中の順)。
 * 部門が無い表と、逆行列係数が全部そろわない表は作らない
 */
export const buildModel = (
  sectors: Sector[],
  inverse: { row_code: string; col_code: string; open: number }[],
): Model => {
  const n = sectors.length;
  if (n === 0) throw new Unavailable("No multipliers by sector");
  const index = new Map(sectors.map((s, i) => [s.code, i]));
  const m = new Float64Array(n * n);
  for (const r of inverse) {
    const i = index.get(r.row_code);
    const j = index.get(r.col_code);
    if (i === undefined || j === undefined)
      throw new Unavailable(`No sector ${r.row_code} or ${r.col_code}`);
    m[i * n + j] = r.open;
  }
  if (inverse.length !== n * n)
    throw new Unavailable(`${inverse.length} inverse coefficients (expected ${n * n})`);
  return { sectors, inverse: m };
};

/** 1 つのバージョンの読み口。削除ファイルのある表は Parquet だけでは読めないので止める */
export const openData = (store: Store, v: Version, cache?: FooterCache): Data => {
  const files = once(async (table: string): Promise<ParquetFile[]> => {
    const data = tableFiles(v, table) ?? [];
    if (data.length === 0) throw new Unavailable(`No ${table}`);
    if (data.some((f) => f.deletes)) throw new Unavailable(`${table} has deletes`);
    return Promise.all(data.map((f) => openParquet(store, f, { cache })));
  });
  const where = async (table: string, tableId: string) =>
    (await Promise.all((await files(table)).map((f) => readWhere(f, "table_id", tableId)))).flat();
  // 係数を計算した表 (multipliers_by_sector に行のある表) だけを返す。行と列の国内生産額が合わない表は
  // japan.tables にあっても係数が無い (pipelines/derive.py)
  const tables = once(async (): Promise<TableInfo[]> => {
    const [rows, computed] = await Promise.all([
      files(TABLES.tables).then((fs) => Promise.all(fs.map((f) => readRows(f)))),
      files(TABLES.multipliers).then((fs) =>
        Promise.all(fs.map((f) => readRows(f, { columns: ["table_id"] }))),
      ),
    ]);
    const ids = new Set(computed.flat().map((r) => String(r.table_id)));
    return rows
      .flat()
      .filter((r) => ids.has(String(r.table_id)) && r.price_basis === "producer")
      .map(toTableInfo)
      .sort((a, b) => a.table_id.localeCompare(b.table_id));
  });
  // 190 部門の表で逆行列係数は 36,100 個 (Float64Array で 290 KB)。isolate に 20 表まで覚える
  const model = once(async (tableId: string): Promise<Model | null> => {
    const known = (await tables(null)).find((t) => t.table_id === tableId);
    if (!known) return null;
    const [rows, inverse] = await Promise.all([
      where(TABLES.multipliers, tableId),
      where(TABLES.inverse, tableId),
    ]);
    return buildModel(
      rows.map(toSector),
      inverse.map((r) => ({
        row_code: String(r.row_code),
        col_code: String(r.col_code),
        open: num(r.open),
      })),
    );
  }, 20);
  return { version: versionName(v), tables: () => tables(null), model };
};

/**
 * データセットの読み方。本番は data-gateway へのサービスバインディング (entrypoint は Internal) で読み、名乗らない。
 * 手元 (pnpm dev) はふつうの fetch で公開の URL (data.queria.io) を読む。
 * セルフホストは、写してある自分の R2 バケット (bucket、datasets/<dataset>/ の下) を読み、data.queria.io は読まない
 */
export type DataOptions = HttpOptions & { bucket?: R2Bucket };

export const dataOptionsOf = (env: {
  DATA?: R2Bucket;
  DATA_GATEWAY?: Fetcher;
  QUERIA_TOKEN?: string;
}): DataOptions => {
  const { DATA: bucket, DATA_GATEWAY: gateway, QUERIA_TOKEN: token } = env;
  if (bucket) return { bucket };
  return gateway
    ? { fetch: (input, init) => gateway.fetch(input, init) }
    : { headers: token ? { Authorization: `Bearer ${token}` } : {} };
};

/** データセット (handle/name) の FDL のリポジトリの URL */
export const datasetUrl = (dataset: string): string =>
  `https://data.queria.io/datasets/${dataset}/`;

/** データセットの読み口 (bucket があればその datasets/<dataset>/ の下、無ければ data.queria.io)。読みの失敗は Unavailable にする */
export const datasetStore = (dataset: string, { bucket, ...http }: DataOptions): Store => {
  const store = bucket
    ? r2Store(bucket, `datasets/${dataset}/`)
    : httpStore(datasetUrl(dataset), http);
  const unavailable = (e: unknown): never => {
    throw new Unavailable("データを読めません", { cause: e });
  };
  return {
    text: (key) => store.text(key).catch(unavailable),
    size: (key) => store.size(key).catch(unavailable),
    range: (key, offset, length) => store.range(key, offset, length).catch(unavailable),
  };
};

const mains = new Map<string, { store: Store; main: Ref; last?: { id: string; data: Data } }>();

/**
 * 読む先。リクエストには今わかっているバージョンで答え、refs/heads/main は裏で読み直す (waitUntil に渡す)。
 * main が進めば、読み直しが終わった次のリクエストから新しいバージョンを読む
 */
export const loadData = async (
  dataset: string,
  http: DataOptions,
  cache: FooterCache,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Data> => {
  let entry = mains.get(dataset);
  if (!entry) {
    const store = datasetStore(dataset, http);
    entry = { store, main: openRef(store, "refs/heads/main") };
    mains.set(dataset, entry);
  }
  const e = entry;
  const v = await e.main.current();
  waitUntil?.(e.main.refresh().catch(console.error));
  if (e.last?.id !== v.record.id) e.last = { id: v.record.id, data: openData(e.store, v, cache) };
  return e.last.data;
};
