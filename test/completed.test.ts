import { describe, expect, it, vi } from "vitest";
import { completed } from "../src/completed";

describe("completed", () => {
  it("先行リクエストが応答しなくても同じ表を開け、遅れて失敗しても成功した値を残す", async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<number>();
      const load = vi.fn().mockReturnValueOnce(stalled.promise).mockResolvedValue(42);
      const read = completed(load);
      const first = read("a");
      await vi.advanceTimersByTimeAsync(1100);
      const retry = read("a");
      await vi.advanceTimersByTimeAsync(90);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(await retry).toBe(42);
      stalled.reject(new Error("cancelled"));
      await expect(first).rejects.toThrow("cancelled");
      expect(await read("a")).toBe(42);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("同じ表だけが先行する読み込みの完了を短時間待つ", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<string>();
      const load = vi.fn((key: string) => (key === "a" ? gate.promise : Promise.resolve(key)));
      const read = completed(load);
      const first = read("a");
      expect(await read("b")).toBe("b");
      const second = read("a");
      await vi.advanceTimersByTimeAsync(300);
      expect(load).toHaveBeenCalledTimes(2);
      gate.resolve("a");
      await vi.advanceTimersByTimeAsync(10);
      expect(await Promise.all([first, second])).toEqual(["a", "a"]);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("失敗した表を再試行し、該当なしは覚える", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
    const read = completed(load);
    await expect(read("a")).rejects.toThrow("offline");
    expect(await read("a")).toBeNull();
    expect(await read("a")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("処理中の読み込みは枠を使わず、完了した順に上限まで保持する", async () => {
    const gate = Promise.withResolvers<string>();
    const load = vi.fn((key: string) => (key === "c" ? gate.promise : Promise.resolve(key)));
    const read = completed(load, 2);
    await read("a");
    await read("b");
    const slow = read("c");
    await read("a");
    expect(load).toHaveBeenCalledTimes(3);
    gate.resolve("c");
    await slow;
    await read("b");
    await read("a");
    expect(load).toHaveBeenCalledTimes(4);
  });
});
