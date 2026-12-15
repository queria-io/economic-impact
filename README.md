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

逆行列係数と部門ごとの係数は、データセットの `japan.leontief_inverse` と `japan.sector_multipliers` をバッチで計算したものです。API は表 ID で 1 つの表の行だけを読み、掛け算と足し算だけをします。

- 需要は生産者価格で渡します。購入者価格の金額は、商業マージンと運輸マージンを商業・運輸の部門に分けてから渡してください
- 全国の表なので、都道府県・市区町村の中だけの効果ではなく、国内全体の効果になります
- 雇用者数の増加は返しません

## セルフホスト

自分の Cloudflare アカウントの Worker として、同じ API を動かせます。産業連関表は自分の R2 バケットに写して読みます。写すのは更新のときだけで、API を呼ぶたびに data.queria.io を読むことはありません。Node.js・pnpm・[uv](https://docs.astral.sh/uv/) を使います。

```bash
cd apis/economic-impact
pnpm install
npx wrangler login
npx wrangler r2 bucket create io-tables-data
```

R2 の [API トークン](https://developers.cloudflare.com/r2/api/tokens/)（S3 互換）を作り、環境変数に入れます。

```bash
export AWS_ENDPOINT_URL=https://<アカウント ID>.r2.cloudflarestorage.com
export AWS_ACCESS_KEY_ID=…
export AWS_SECRET_ACCESS_KEY=…
```

表を写して、デプロイします。

```bash
pnpm mirror
pnpm self-host
```

`https://economic-impact.<アカウントのサブドメイン>.workers.dev` で API が動きます。設定は [`wrangler.self-host.jsonc`](wrangler.self-host.jsonc) にあります。

- `pnpm mirror` は [`fdl mirror`](https://fdl.queria.io/reference/cli#fdl-mirror) で、`https://data.queria.io/datasets/queria/io_tables/` の今のバージョンを `s3://io-tables-data/datasets/queria/io_tables/` に写します。data.queria.io への要求は 1 分に 200 回までに間引くので、トークンなしの上限（IP アドレスごとに 1 分 300 回）の中で写せます。バケット名を変えるときは `R2_BUCKET` に入れ、`wrangler.self-host.jsonc` の `bucket_name` も合わせます
- Queria の表は更新されます。追従するのは必要なときだけで構いません。追従するときは `pnpm mirror` をもう一度実行します。写してあるファイルは飛ばすので、新しいファイルだけが写ります。`pnpm mirror --prune` で、今のバージョンが使わない古いファイルをバケットから消せます
- データの更新を引き受ける代わりに、API の呼び出しに Queria への依存も料金もありません
- API キーの照合と回数の上限は付けていません。外に公開するときは、Cloudflare の WAF のレート制限などで上限をかけます

## 開発

```bash
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm check       # oxlint + oxfmt --check
pnpm dev         # data.queria.io の公開のデータを読む（wrangler.dev.jsonc）
```

データは data.queria.io の `datasets/queria/io_tables/` から、FDL の `refs/heads/main` が指すバージョンの Parquet を HTTP の Range で読みます（`src/source.ts`）。

## デプロイ

Cloudflare の Workers Builds が、`production` ブランチへの push で本番（`queria-economic-impact`、https://economic-impact.queria.io）に、`main` への push で stg（`queria-economic-impact-stg`、https://economic-impact.stg.queria.io）にデプロイします。main に入った変更は、main → production の PR を「Create a merge commit」でマージすると本番に出ます。

stg は誰でも呼べますが、キーなしの試用はなく、stg の Queria で発行した API キーが要ります。キーは stg の Queria で照合します。データは本番と同じ data.queria.io の公開データセットを読みます。手でデプロイするときは `pnpm run deploy`（本番）か `pnpm run deploy:stg`（stg）を実行します。

## ライセンス

MIT License（`LICENSE`）。データは出典の利用条件に従います（[dataset-io-tables の README](https://github.com/queria-io/dataset-io-tables#readme)）。
