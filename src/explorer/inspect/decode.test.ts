import { describe, expect, it } from "vitest";
import { layerById } from "../catalog";
import { decodeValue, heightSeries } from "./decode";

const L = (id: string) => layerById(id)!;

describe("decodeValue gfc-2020", () => {
  it("0 is Not forest, 1 Forest, 255 no data", () => {
    expect(decodeValue(L("gfc-2020"), [0]).label).toBe("Not forest");
    expect(decodeValue(L("gfc-2020"), [1]).label).toBe("Forest");
    expect(decodeValue(L("gfc-2020"), [255]).label).toBe("no data");
  });
});

describe("decodeValue", () => {
  it("null is no data", () => {
    expect(decodeValue(L("forty-v2"), null)).toEqual({ label: "no data" });
  });
  it("forty-v2 argmax with percentages", () => {
    const d = decodeValue(L("forty-v2"), [200, 10, 0, 0, 0, 40, 0]);
    expect(d.label).toBe("Primary");
    expect(d.color).toBe("#1B7837");
    expect(d.detail).toContain("80%");
    expect(d.detail).toContain("Other land 16%");
  });
  it("forty-v2 nodata", () => {
    expect(decodeValue(L("forty-v2"), [255, 255, 255, 255, 255, 255, 255]).label).toBe("no data");
  });
  it("forty-v1 implicit other land", () => {
    expect(decodeValue(L("forty-v1"), [10, 0, 0, 0, 0]).label).toBe("Other land");
  });
  it("year layers", () => {
    expect(decodeValue(L("tmf-deforestation-year"), [2014]).label).toBe("Deforested in 2014");
    expect(decodeValue(L("tmf-deforestation-year"), [0]).label).toBe("Never");
    expect(decodeValue(L("tmf-degradation-year"), [2003]).label).toBe("Degraded in 2003");
  });
  it("class layers use the legend", () => {
    const d = decodeValue(L("tmf-annual-change"), [3]);
    expect(d.label).toBe("Deforested land");
    expect(d.color).toBe("#FF870F");
    expect(decodeValue(L("tmf-annual-change"), [0]).label).toBe("no data");
    expect(decodeValue(L("tmf-annual-change"), [99]).label).toBe("no data");
  });
  it("drivers class plus probabilities", () => {
    const d = decodeValue(L("drivers"), [1, 200, 0, 0, 0, 0, 0, 25]);
    expect(d.label).toBe("Permanent agriculture");
    expect(d.detail).toContain("80%");
    expect(d.detail).toContain("Other natural disturbances 10%");
    expect(decodeValue(L("drivers"), [255, 0, 0, 0, 0, 0, 0, 0]).label).toBe("no data");
  });
});

describe("decodeValue Hansen", () => {
  it("lossyear reads 1..25 as 2001..2025 and 0 as no loss", () => {
    const d = decodeValue(L("hansen-lossyear"), [18]);
    expect(d.label).toBe("Loss in 2018");
    expect(d.color).toMatch(/^#[0-9A-F]{6}$/);
    expect(decodeValue(L("hansen-lossyear"), [1]).color).toBe("#FFFF66");
    expect(decodeValue(L("hansen-lossyear"), [25]).color).toBe("#800080");
    expect(decodeValue(L("hansen-lossyear"), [0]).label).toBe("No loss");
  });
  it("tree cover is a percentage, 0 is none", () => {
    expect(decodeValue(L("hansen-treecover2000"), [73]).label).toBe("73% tree cover in 2000");
    expect(decodeValue(L("hansen-treecover2000"), [0]).label).toBe("No tree cover");
  });
  it("gain and data mask use their legends", () => {
    expect(decodeValue(L("hansen-gain"), [1]).label).toBe("Forest gain 2000–2012");
    expect(decodeValue(L("hansen-gain"), [0]).label).toBe("No gain");
    expect(decodeValue(L("hansen-datamask"), [2]).label).toBe("Permanent water");
    expect(decodeValue(L("hansen-datamask"), [0]).label).toBe("no data");
  });
});

describe("decodeValue ECHOSAT", () => {
  it("shows canopy height in metres with its ramp colour", () => {
    const d = decodeValue(L("echosat-canopy-height"), [23.46]);
    expect(d.label).toBe("23.5 m canopy height");
    expect(d.color).toMatch(/^#[0-9A-F]{6}$/i);
    expect(decodeValue(L("echosat-canopy-height"), null).label).toBe("no data");
  });
});

describe("heightSeries", () => {
  const years = [2018, 2019, 2020, 2021, 2022, 2023, 2024];
  it("converts cm to metres at 0.1 and leaves nodata years as gaps", () => {
    const s = heightSeries(L("echosat-canopy-height"), years, [2346, 2350, -9999, 0, 100, 4001, -9999]);
    expect(s.map((x) => x.metres)).toEqual([23.5, 23.5, null, 0, 1, 40, null]);
    expect(s.map((x) => x.year)).toEqual(years);
  });
  it("is all gaps without a read", () => {
    expect(heightSeries(L("echosat-canopy-height"), years, null).every((x) => x.metres === null)).toBe(true);
  });
});
