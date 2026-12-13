import { ApiError } from "@queria-io/api-kit";

// 経済波及効果の計算。逆行列係数 [I-(I-M)A]^-1 と部門ごとの係数 (データセットの multipliers_by_sector) から、
// 最終需要の増加が生む生産・粗付加価値・雇用者所得の増加を、掛け算と足し算だけで求める。
// データを読む処理を持たないので、ブラウザでも Worker でも同じように使える
//
// 計算の手順 (総務省・都道府県の経済波及効果の計算と同じ型)
// 1. 直接効果: 最終需要 d のうち国内で生産される分 (1 - M) d。domestic を渡したときは d をそのまま使う
// 2. 1 次波及効果: 直接効果を満たすために生まれる生産 X1 = B (1 - M) d から直接効果を引いた分
// 3. 2 次波及効果: X1 で増えた雇用者所得 W1 に消費転換係数 k を掛けた額が、民間消費支出の構成比 c で
//    各部門の最終需要になり、そこから生まれる生産 X2 = B (1 - M) c k W1。k を渡したときだけ計算する
// 粗付加価値と雇用者所得は、それぞれの生産に粗付加価値率と雇用者所得率を掛けて求める

/** 部門ごとの係数。1 つの表の内生部門 1 つ */
export type Sector = {
  code: string;
  name: string;
  /** 輸入係数 M */
  import_coefficient: number;
  /** 粗付加価値率 */
  value_added_ratio: number;
  /** 雇用者所得率。古い表で無いときは null */
  compensation_ratio: number | null;
  /** 民間消費支出の構成比 (表で合計すると 1)。古い表で無いときは null */
  household_consumption_share: number | null;
};

/** 1 つの表のモデル。inverse は逆行列係数 (open) を行優先で並べた n × n の配列 (inverse[i * n + j] が行 i・列 j) */
export type Model = { sectors: Sector[]; inverse: Float64Array };

/** 最終需要の増加。金額の単位は呼び手が決める (応答も同じ単位になる) */
export type Demand = { code: string; amount: number };

export type Options = {
  /** 消費転換係数 (雇用者所得の増加のうち消費に回る割合)。渡したときだけ 2 次波及効果を計算する */
  consumptionRate?: number;
  /** true のとき、需要はすべて国内で生産されるものとして輸入係数を掛けない (地元の工事の発注額など) */
  domestic?: boolean;
};

/** 生産・粗付加価値・雇用者所得の増加 */
export type Effect = { output: number; value_added: number; compensation: number | null };

export type SectorEffect = {
  code: string;
  name: string;
  direct: number;
  first_indirect: number;
  second_indirect: number | null;
  total: number;
};

export type Impact = {
  demand: number;
  direct: Effect;
  first_indirect: Effect;
  second_indirect: Effect | null;
  total: Effect;
  /** 総合効果の生産 ÷ 最終需要 */
  multiplier: number | null;
  sectors: SectorEffect[];
};

/** 計算できない入力。メッセージは利用者にそのまま返す */
/** 表では計算できない入力。invalid_request で返す */
export class ImpactError extends ApiError {
  constructor(message: string) {
    super("invalid_request", message, 400);
  }
}

const sum = (xs: ArrayLike<number>): number => Array.from(xs).reduce((a, b) => a + b, 0);

const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number =>
  Array.from(a).reduce((s, x, i) => s + x * b[i]!, 0);

/** 逆行列係数 × ベクトル */
const multiply = (inverse: Float64Array, v: Float64Array): Float64Array => {
  const n = v.length;
  return Float64Array.from({ length: n }, (_, i) => dot(inverse.subarray(i * n, (i + 1) * n), v));
};

/** 国内で生産される分 (1 - M) d */
const domesticPart = (sectors: Sector[], d: Float64Array, domestic: boolean): Float64Array =>
  domestic ? d : d.map((x, i) => (1 - sectors[i]!.import_coefficient) * x);

const ratios = (sectors: Sector[], pick: (s: Sector) => number | null): Float64Array | null =>
  sectors.some((s) => pick(s) === null) ? null : Float64Array.from(sectors, (s) => pick(s)!);

const effectOf = (x: Float64Array, va: Float64Array, w: Float64Array | null): Effect => ({
  output: sum(x),
  value_added: dot(va, x),
  compensation: w ? dot(w, x) : null,
});

/** 部門コードの順の需要のベクトル。知らない部門と同じ部門の重複は断る */
export const demandVector = (sectors: Sector[], demand: Demand[]): Float64Array => {
  const index = new Map(sectors.map((s, i) => [s.code, i]));
  const d = new Float64Array(sectors.length);
  const seen = new Set<string>();
  for (const { code, amount } of demand) {
    const i = index.get(code);
    if (i === undefined) throw new ImpactError(`Sector code ${code} is not in this table`);
    if (seen.has(code)) throw new ImpactError(`Sector code ${code} appears more than once`);
    seen.add(code);
    d[i] = amount;
  }
  return d;
};

export const impact = (model: Model, demand: Demand[], options: Options = {}): Impact => {
  const { sectors, inverse } = model;
  if (inverse.length !== sectors.length ** 2)
    throw new Error("The inverse matrix size does not match the number of sectors");
  const d = demandVector(sectors, demand);
  const domestic = options.domestic ?? false;
  const va = Float64Array.from(sectors, (s) => s.value_added_ratio);
  const w = ratios(sectors, (s) => s.compensation_ratio);

  const direct = domesticPart(sectors, d, domestic);
  const x1 = multiply(inverse, direct);
  const first = x1.map((x, i) => x - direct[i]!);

  const second = (() => {
    const k = options.consumptionRate;
    if (k === undefined) return null;
    const c = ratios(sectors, (s) => s.household_consumption_share);
    if (!w || !c)
      throw new ImpactError(
        "This table has no compensation ratio or household consumption shares for second-round effects",
      );
    const consumption = k * dot(w, x1);
    // 消費は家計が買うものなので、地元の発注とは違い輸入係数を掛ける
    return multiply(
      inverse,
      domesticPart(
        sectors,
        c.map((share) => share * consumption),
        false,
      ),
    );
  })();

  const total = x1.map((x, i) => x + (second ? second[i]! : 0));
  const demandTotal = sum(d);
  return {
    demand: demandTotal,
    direct: effectOf(direct, va, w),
    first_indirect: effectOf(first, va, w),
    second_indirect: second ? effectOf(second, va, w) : null,
    total: effectOf(total, va, w),
    multiplier: demandTotal === 0 ? null : sum(total) / demandTotal,
    sectors: sectors.map((s, i) => ({
      code: s.code,
      name: s.name,
      direct: direct[i]!,
      first_indirect: first[i]!,
      second_indirect: second ? second[i]! : null,
      total: total[i]!,
    })),
  };
};
