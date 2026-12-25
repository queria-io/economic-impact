# CLAUDE.md

Queria の経済波及効果の API (economic-impact.queria.io)。産業連関表の逆行列係数から、最終需要の増加が生む生産・粗付加価値・雇用者所得の増加を返す Cloudflare Worker。使い方と計算方法は [README.md](README.md) が正。

- API で係数を作らない。逆行列係数と部門ごとの係数は `queria/io_tables` のデータセット (queria-io/dataset-io-tables) が列にしている。解釈を変えるときはデータセットの列を変える
- 産業連関表は、`sdb.config.ts` がデータセットから作る索引 (静的アセット) から読む。列や検索を変えるときは `sdb.config.ts` と `src/source.ts` を一緒に直し、`pnpm build` で `src/sdb.generated.ts` を作り直す
- 計算は `src/impact.ts` に置き、データを読む処理を入れない
- API キーの照合・エラーの形・CORS は `src/api/` にある
- `pnpm test`・`pnpm typecheck`・`pnpm check` を通してから PR を出す
- `main` への直接コミットはしない。PR にして出し、マージは人間が行う。コミットメッセージは Conventional Commits

```bash
pnpm install
pnpm test && pnpm typecheck && pnpm check
pnpm build   # 索引を作る
```
