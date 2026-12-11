import { describe, expect, it } from "vitest";
import { heightAxisMax } from "./chart";

const pts = (...m: (number | null)[]) => m.map((metres, i) => ({ year: 2018 + i, metres }));

describe("heightAxisMax", () => {
  it("is at least 5 m", () => {
    expect(heightAxisMax(pts(0, 1.2, null))).toBe(5);
    expect(heightAxisMax(pts(null, null))).toBe(5);
  });
  it("rounds the maximum up to a multiple of 5 m", () => {
    expect(heightAxisMax(pts(3, 12.1, null))).toBe(15);
    expect(heightAxisMax(pts(20))).toBe(20);
  });
});
