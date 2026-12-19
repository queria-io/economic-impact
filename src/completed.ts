const waitMs = 1200;
const pollMs = 10;

/**
 * リクエストをまたいで共有するのは完了した値だけ。ほかの要求が開始した
 * I/O の Promise は、その要求が切断されると解決しないことがある。
 *
 * 同じ表に要求が集中した場合だけ、同じキーの読み込みが終わるのを短時間待つ。
 * 中断時に finally が走らなくても、待つ回数と残る目印は有限にする。
 */
export const completed = <K, T>(load: (key: K) => Promise<T>, max = 20) => {
  const kept = new Map<K, T>();
  // 実ストレージでは初回の複数の Range 読み取りに数百msかかる。
  // 先行要求の開始時刻を基準にして、切断後の再試行や入れ子の待機を長引かせない。
  const loading = new Map<K, { started: number }>();
  const remember = <V>(map: Map<K, V>, key: K, value: V) => {
    map.set(key, value);
    if (map.size > max) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
    }
  };
  return async (key: K): Promise<T> => {
    const hit = kept.get(key);
    if (hit !== undefined) return hit;
    const previous = loading.get(key);
    for (let i = 0; previous && i < waitMs / pollMs; i++) {
      if (loading.get(key) !== previous || Date.now() - previous.started >= waitMs) break;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      const ready = kept.get(key);
      if (ready !== undefined) return ready;
    }
    const marker = { started: Date.now() };
    remember(loading, key, marker);
    try {
      const value = await load(key);
      remember(kept, key, value);
      return value;
    } finally {
      if (loading.get(key) === marker) loading.delete(key);
    }
  };
};
