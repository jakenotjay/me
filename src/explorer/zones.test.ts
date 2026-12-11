import { describe, expect, it } from "vitest";
import { UTM_ZONES, zoneAt, zoneByName, zonesInBounds } from "./zones";

const names = (z: { name: string }[]) => z.map((x) => x.name).sort();

describe("UTM zone index", () => {
  it("lists 60 zones per hemisphere with their EPSG codes and extents", () => {
    expect(UTM_ZONES).toHaveLength(120);
    expect(zoneByName("30N")).toEqual({ name: "30N", epsg: 32630, bbox: [-6, 0, 0, 84] });
    expect(zoneByName("30S")).toEqual({ name: "30S", epsg: 32730, bbox: [-6, -80, 0, 0] });
    expect(zoneByName("1N")!.bbox).toEqual([-180, 0, -174, 84]);
    expect(zoneByName("60S")!.bbox).toEqual([174, -80, 180, 0]);
  });
});

describe("zoneAt", () => {
  it("picks the zone by longitude and hemisphere", () => {
    expect(zoneAt(-3, 40)?.name).toBe("30N");
    expect(zoneAt(-3, -20)?.name).toBe("30S");
    expect(zoneAt(-179.9, 10)?.name).toBe("1N");
    expect(zoneAt(179.9, -10)?.name).toBe("60S");
    expect(zoneAt(0, 51.5)?.name).toBe("31N");
  });

  it("gives the equator to the north and wraps longitudes", () => {
    expect(zoneAt(-3, 0)?.name).toBe("30N");
    expect(zoneAt(180, 10)?.name).toBe("1N");
    expect(zoneAt(183, 10)?.name).toBe("1N");
  });

  it("is null beyond 84N and 80S or for non-finite input", () => {
    expect(zoneAt(0, 85)).toBeNull();
    expect(zoneAt(0, -80.5)).toBeNull();
    expect(zoneAt(NaN, 0)).toBeNull();
  });
});

describe("zonesInBounds", () => {
  it("returns the one zone a small box sits in", () => {
    expect(names(zonesInBounds([-5, 40, -1, 44]))).toEqual(["30N"]);
  });

  it("returns neighbours and both hemispheres a box spans", () => {
    expect(names(zonesInBounds([-8, -2, 2, 2]))).toEqual(["29N", "29S", "30N", "30S", "31N", "31S"]);
  });

  it("does not count a box that only touches a zone edge", () => {
    expect(names(zonesInBounds([-6, 10, 0, 20]))).toEqual(["30N"]);
  });

  it("is empty where no zone reaches: over the poles", () => {
    expect(zonesInBounds([0, 85, 10, 89])).toEqual([]);
    expect(zonesInBounds([0, -89, 10, -81])).toEqual([]);
  });

  it("wraps across the antimeridian", () => {
    expect(names(zonesInBounds([178, 10, 182, 20]))).toEqual(["1N", "60N"]);
    expect(names(zonesInBounds([-182, 10, -178, 20]))).toEqual(["1N", "60N"]);
  });

  it("takes every zone for a box of 360 degrees or more", () => {
    expect(zonesInBounds([-200, -90, 200, 90])).toHaveLength(120);
  });

  it("is empty for an inverted or non-finite box", () => {
    expect(zonesInBounds([10, 0, 0, 10])).toEqual([]);
    expect(zonesInBounds([NaN, 0, 1, 1])).toEqual([]);
  });
});
