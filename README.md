# 経済波及効果 API

産業連関表の逆行列係数から、最終需要の増加（イベントの開催・施設の建設・観光客の消費など）が生む生産・粗付加価値・雇用者所得の増加（経済波及効果）を計算する Cloudflare Workers の API です。表は [queria-io/dataset-io-tables](https://github.com/queria-io/dataset-io-tables) のデータセット（Queria の `io_tables`）の全国の産業連関表・接続産業連関表・延長産業連関表です。

- `GET /v1/tables`: 計算に使える表の一覧（`kind`・`year` で絞る）
- `GET /v1/tables/{table_id}`: 表の部門と係数
- `POST /v1/impact`: 最終需要の増加から経済波及効果を計算する

仕様は `/docs`（`/openapi.json`）にあります。

未定義のクエリパラメータや JSON のキー（入れ子も含む）を渡すと、400（`invalid_request`）を返します。

```bash
curl -X POST "https://economic-impact.queria.io/v1/impact" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"table_id":"national_2020_37","demand":[{"sector":"11","amount":10000}],"consumption_rate":0.7}'
```

## 計算方法

`src/impact.ts` が計算します。データを読む処理を持たないので、ブラウザでもサーバーでも同じように使えます。

1. 直接効果: 最終需要の増加 d のうち国内で生産される分 (I - M) d。M は輸入係数の対角行列です。`domestic: true` のときは d をそのまま使います（地元の工事の発注額など、国内で生産されることが分かっている需要）
2. 1 次波及効果: 直接効果を満たすために生まれる生産 X1 = [I - (I - M)A]^-1 (I - M) d から直接効果を引いた分
3. 2 次波及効果: X1 で増えた雇用者所得に消費転換係数 k を掛けた額を、民間消費支出の構成比で部門に配った需要から生まれる生産。`consumption_rate`（k）を渡したときだけ計算します
4. 粗付加価値と雇用者所得は、それぞれの生産に部門の粗付加価値率と雇用者所得率を掛けて求めます

逆行列係数と部門ごとの係数は、データセットの `japan.leontief_inverse_coefficients` と `japan.multipliers_by_sector` をバッチで計算したものです。API は表 ID で 1 つの表のファイルだけを読み、掛け算と足し算だけをします。

- 需要は生産者価格で渡します。購入者価格の金額は、商業マージンと運輸マージンを商業・運輸の部門に分けてから渡してください
- 全国の表なので、都道府県・市区町村の中だけの効果ではなく、国内全体の効果になります
- 雇用者数の増加は返しません

## セルフホスト

自分の Cloudflare アカウントの Worker として、同じ API を動かせます。産業連関表の索引は手元で作り、Worker の静的アセットとして一緒にデプロイします。Node.js 24 と pnpm を使います。

```bash
git clone https://github.com/queria-io/economic-impact.git
cd economic-impact
pnpm install
npx wrangler login
pnpm self-host
```

`https://economic-impact.<アカウントのサブドメイン>.workers.dev` で API が動きます。設定は [`wrangler.self-host.jsonc`](wrangler.self-host.jsonc) にあります。

- `pnpm self-host` は、data.queria.io の `io_tables` の今のバージョンから索引を作ってからデプロイします。API を呼ぶたびに data.queria.io を読むことはありません。新しいデータを使うときは、もう一度実行します
- API の呼び出しに Queria への依存も料金もありません
- API キーの照合と回数の上限は付けていません。外に公開するときは、Cloudflare の WAF のレート制限などで上限をかけます

## 開発

索引を作るときは、SDB の `source/fdl` が FDL SDK で公開バージョンを一度だけ選び、目録のハッシュを確認します。DuckDB がそのコミットの Iceberg カタログを開き、削除済みの行を除いて読みます。

```bash
pnpm install
pnpm build       # data.queria.io の io_tables から索引を作る（public/data/ と src/sdb.generated.ts）
pnpm test        # vitest
pnpm typecheck
pnpm check       # oxlint + oxfmt --check
pnpm dev         # 索引を作ってから起動する（wrangler.dev.jsonc）
```

[SDB](https://github.com/queria-io/static-db-builder) が、[`sdb.config.ts`](sdb.config.ts) の設定で data.queria.io の `datasets/queria/io_tables/` から索引を作ります。索引は 1 つの産業連関表を 1 行にまとめた表で、Worker（`src/source.ts`）は表の一覧と、表 ID のファイル 1 つだけを読みます。

- `public/` は Git に入れません。`src/sdb.generated.ts`（列の型と検索の一覧）は生成されたファイルで、Git に入れます
- データセットの列や型が変わるとビルドが止まります。内容を確認して `pnpm exec sdb build --update` で受け入れ、書き換わった `src/sdb.generated.ts` をコミットします

## デプロイ

Cloudflare の Workers Builds が、`production` ブランチへの push で本番（`queria-economic-impact`、https://economic-impact.queria.io）に、`main` への push で stg（`queria-economic-impact-stg`、https://economic-impact.stg.queria.io）にデプロイします。main に入った変更は、main → production の PR を「Create a merge commit」でマージすると本番に出ます。索引は `pnpm run deploy` と `pnpm run deploy:stg` の中で作ります。`io_tables` に新しい表を足したときは、もう一度デプロイすると API に反映されます。

stg は誰でも呼べますが、キーなしの試用はなく、stg の Queria で発行した API キーが要ります。キーは stg の Queria で照合します。索引は本番と同じ data.queria.io の公開データセットから作ります。手でデプロイするときは `pnpm run deploy`（本番）か `pnpm run deploy:stg`（stg）を実行します。

## ライセンス

MIT License（`LICENSE`）。データは出典の利用条件に従います（[dataset-io-tables の README](https://github.com/queria-io/dataset-io-tables#readme)）。
