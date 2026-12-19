import { describe, expect, it } from "vitest";

import { buildModel, Unavailable } from "../src/source";
import { model } from "./model";

describe("buildModel", () => {
  it("行の並びによらず部門の順の行列にする", () => {
    const n = 2;
    const rows = [...model.inverse].map((open, k) => ({
      row_code: model.sectors[Math.floor(k / n)]!.code,
      col_code: model.sectors[k % n]!.code,
      open,
    }));
    expect(buildModel(model.sectors, rows.reverse()).inverse).toEqual(model.inverse);
  });

  it("逆行列係数が欠けた表は読めないものとして止める", () => {
    expect(() => buildModel(model.sectors, [])).toThrow(Unavailable);
    expect(() => buildModel([], [])).toThrow(Unavailable);
  });
});
