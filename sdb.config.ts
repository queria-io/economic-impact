import { fdlSource } from "@queria-io/fdl-files/sdb";
import { describeSource, type SourcePlugin } from "static-db-builder/build";
import { all, exact } from "static-db-builder/engine/parquet";
import { workersAssets } from "static-db-builder/host/workers-assets";
import { views } from "static-db-builder/source/views";

const fdl = fdlSource(describeSource);

/**
 * Worker が読む表を io_tables の japan から作る。
 * tables: 係数を計算した生産者価格評価の表の一覧。行と列の国内生産額が合わない表には係数が無い
 * models: 1 行が 1 つの表。部門の値は表の中の順、逆行列係数は行優先で並べた配列
 */
export const withModels = (source: SourcePlugin) =>
  views(source, {
    tables: `
      select table_id, kind, series, year, price, real_base_year, classification, sector_count, title, source_url
      from tables
      where price_basis = 'producer' and table_id in (select table_id from multipliers_by_sector)`,
    models: `
      with coefficients as (
        select m.*, s.position
        from multipliers_by_sector as m
        join sectors as s on s.table_id = m.table_id and s.code = m.code and s.side = 'col'
      ),
      inverses as (
        select i.table_id, list(i.open order by r.position, c.position) as inverse
        from leontief_inverse_coefficients as i
        join coefficients as r on r.table_id = i.table_id and r.code = i.row_code
        join coefficients as c on c.table_id = i.table_id and c.code = i.col_code
        group by i.table_id
      )
      select
        table_id,
        list(code order by position) as codes,
        list(name order by position) as names,
        list(import_coefficient order by position) as import_coefficients,
        list(value_added_ratio order by position) as value_added_ratios,
        list(compensation_ratio order by position) as compensation_ratios,
        list(household_consumption_share order by position) as household_consumption_shares,
        any_value(inverse) as inverse
      from coefficients join inverses using (table_id)
      group by table_id`,
  });

export default {
  source: withModels(fdl("https://data.queria.io/datasets/queria/io_tables/", { schema: "japan" })),
  indexes: {
    tables: { all: all({ order: ["table_id"] }) },
    models: { byTable: exact("table_id") },
  },
  host: workersAssets({ directory: "./public/data" }),
};
