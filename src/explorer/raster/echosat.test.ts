import { readFileSync } from "node:fs";
import * as zarr from "zarrita";
import { afterEach, describe, expect, it } from "vitest";
import { layerById } from "../catalog";
import type { ExplorerState } from "../state";
import { yearIndex } from "../state";
import { buildDeckLayers, disposeDropped, frameLayerIds, setPreparingState, setViewBounds } from "./layers";
import { rescaleToIndex } from "./colormap";
import { finestLevel, isMissingStore, locate, openZarr, readPoint, readTile, withArrayAssets, type AsyncStore } from "./zarr";

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/echosat/${path}`, import.meta.url), "utf8"));

const zone = fixture("30N/zarr.json");
const r10m = fixture("30N/r10m/canopy_height/zarr.json");
const r1280m = fixture("30N/r1280m/canopy_height/zarr.json");
const def = layerById("echosat-canopy-height")!;

const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const memoryStore = (files: Map<string, Uint8Array>) =>
  ({
    get: async (key: string) => files.get(key),
    getRange: async (key: string, r: { offset: number; length: number }) => files.get(key)?.slice(r.offset, r.offset + r.length),
  }) as unknown as AsyncStore;

describe("ECHOSAT fixture metadata", () => {
  const layout = zone.attributes.multiscales.layout as { asset: string; "spatial:shape": number[] }[];

  it("is a zone group with eight levels, r10m to r1280m", () => {
    expect(zone.attributes["proj:code"]).toBe("EPSG:32630");
    expect(layout.map((l) => l.asset)).toEqual(["r10m", "r20m", "r40m", "r80m", "r160m", "r320m", "r640m", "r1280m"]);
    expect(withArrayAssets(zone.attributes, "canopy_height").multiscales).toMatchObject({
      layout: [{ asset: "r10m/canopy_height" }, { asset: "r20m/canopy_height" }, ...Array(6).fill(expect.anything())],
    });
  });

  it("takes the 10 m UTM grid as the finest level", () => {
    expect(finestLevel(zone.attributes)).toEqual({ transform: [10, 0, 163840, 0, -10, 8519680], shape: [815104, 74624] });
  });

  it("has int16 (time, y, x) arrays in cm with fill -9999, sharded into non-square coarse chunks", () => {
    for (const meta of [r10m, r1280m]) {
      expect(meta.data_type).toBe("int16");
      expect(meta.dimension_names).toEqual(["time", "y", "x"]);
      expect(meta.fill_value).toBe(-9999);
      expect(meta.shape[0]).toBe(7);
    }
    expect(r10m.codecs[0].configuration.chunk_shape).toEqual([1, 512, 512]);
    expect(r1280m.codecs[0].configuration.chunk_shape).toEqual([1, 32, 512]);
  });

  /** The fixture has the finest and coarsest levels; the ones between are derived from the layout. */
  function zoneStore() {
    const levelMeta = (i: number) => {
      if (i === 0) return r10m;
      if (i === layout.length - 1) return r1280m;
      const rows = Math.max(32, 512 >> i);
      const sharded = structuredClone(r10m);
      sharded.shape = [7, ...layout[i]["spatial:shape"]];
      sharded.chunk_grid.configuration.chunk_shape = [7, rows * 8, 1024];
      sharded.codecs[0].configuration.chunk_shape = [1, rows, 512];
      return sharded;
    };
    const metadata: Record<string, unknown> = {};
    layout.forEach((l, i) => {
      metadata[l.asset] = { zarr_format: 3, node_type: "group", attributes: {} };
      metadata[`${l.asset}/canopy_height`] = levelMeta(i);
    });
    const root = { ...zone, consolidated_metadata: { kind: "inline", must_understand: false, metadata } };
    return memoryStore(new Map([["/zarr.json", json(root)]]));
  }

  it("opens with a per-level tile width and height from the inner chunks", async () => {
    const { source } = await openZarr(zoneStore(), "canopy_height");
    expect(source.dimensionNames).toEqual(["time", "y", "x"]);
    expect(source.levels.map((a) => a.chunks)).toEqual([
      [1, 512, 512], [1, 256, 512], [1, 128, 512], [1, 64, 512], [1, 32, 512], [1, 32, 512], [1, 32, 512], [1, 32, 512],
    ]);
    // The tileset runs coarsest first, each level with its own non-square tile.
    expect(source.tilesetDescriptor.levels.map((l) => [l.tileWidth, l.tileHeight])).toEqual([
      [512, 32], [512, 32], [512, 32], [512, 32], [512, 64], [512, 128], [512, 256], [512, 512],
    ]);
  });

  it("reads the finest level's chunk and shard shape and CRS from the array metadata", async () => {
    const opened = await openZarr(zoneStore(), "canopy_height");
    expect(opened.chunk).toEqual([512, 512]);
    expect(opened.shard).toEqual([4096, 2048]);
    expect(opened.crs).toBe(32630);
  });
});

describe("locate in a UTM grid", () => {
  const level = finestLevel(zone.attributes);
  it("counts pixels from the grid's north-west corner with the real chunk and shard sizes", () => {
    expect(locate(level, 163840 + 5, 8519680 - 5, [512, 512], [4096, 2048])).toEqual({ row: 0, col: 0, chunk: [0, 0], shard: [0, 0] });
    expect(locate(level, 163840 + 10 * 2048, 8519680 - 10 * 4096, [512, 512], [4096, 2048])).toMatchObject({
      row: 4096, col: 2048, chunk: [8, 4], shard: [1, 1],
    });
  });

  it("is null outside the grid", () => {
    expect(locate(level, 163839, 8519679)).toBeNull();
    expect(locate(level, 163840 + 10 * 74624, 8519680 - 5)).toBeNull();
  });
});

describe("int16 rescale", () => {
  it("maps 0..range onto 1..255, clamps, and sends nodata to 0", () => {
    const out = rescaleToIndex(Int16Array.of(-9999, 0, 2000, 4000, 5000, -5), 0, 4000, [-9999]);
    expect(Array.from(out)).toEqual([0, 1, 128, 255, 255, 1]);
  });
});

describe("reading a time-pinned int16 array", () => {
  // 64 x 64 pixels in one (7, 32, 32) chunk grid: the value is 1000 * (time + 1) + row, and chunk (0, 1) is absent.
  const T = 7;
  async function store() {
    const attrs = structuredClone(zone.attributes);
    attrs.multiscales.layout = [{ ...attrs.multiscales.layout[0], "spatial:shape": [64, 64] }];
    const meta = {
      zarr_format: 3, node_type: "array", shape: [T, 64, 64], data_type: "int16",
      chunk_grid: { name: "regular", configuration: { chunk_shape: [T, 32, 32] } },
      chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
      fill_value: -9999,
      codecs: [{ name: "bytes", configuration: { endian: "little" } }],
      dimension_names: ["time", "y", "x"], attributes: {},
    };
    const chunk = new Int16Array(T * 32 * 32);
    for (let t = 0; t < T; t++) for (let r = 0; r < 32; r++) for (let c = 0; c < 32; c++) chunk[(t * 32 + r) * 32 + c] = 1000 * (t + 1) + r;
    const root = {
      ...zone, attributes: attrs,
      consolidated_metadata: { kind: "inline", must_understand: false, metadata: {
        r10m: { zarr_format: 3, node_type: "group", attributes: {} }, "r10m/canopy_height": meta,
      } },
    };
    return memoryStore(new Map<string, Uint8Array>([
      ["/zarr.json", json(root)],
      ["/r10m/canopy_height/c/0/0/0", new Uint8Array(chunk.buffer)],
    ]));
  }
  const xy = (col: number, row: number): [number, number] => [163840 + 10 * col + 5, 8519680 - 10 * row - 5];

  it("returns the selected year's value in metres", async () => {
    const opened = await openZarr(await store(), "canopy_height");
    const opts = { scale: 0.01, nodata: [-9999] };
    expect(await readPoint(opened, ...xy(3, 7), undefined, { ...opts, selection: { time: 0 } })).toEqual([(1000 + 7) * 0.01]);
    expect(await readPoint(opened, ...xy(3, 7), undefined, { ...opts, selection: { time: 6 } })).toEqual([(7000 + 7) * 0.01]);
  });

  it("is null on the fill value and outside the grid, and needs a time selection", async () => {
    const opened = await openZarr(await store(), "canopy_height");
    const opts = { nodata: [-9999], selection: { time: 2 } };
    expect(await readPoint(opened, ...xy(40, 7), undefined, opts)).toBeNull();
    expect(await readPoint(opened, ...xy(64, 7), undefined, opts)).toBeNull();
    await expect(readPoint(opened, ...xy(3, 7))).rejects.toThrow(/time/);
  });

  it("reads a tile as int16 rows x cols for one time index", async () => {
    const { source } = await openZarr(await store(), "canopy_height");
    const tile = await readTile(source.levels[0] as zarr.Array<"int16">, [4, zarr.slice(0, 32), zarr.slice(0, 32)]);
    expect([tile.height, tile.width]).toEqual([32, 32]);
    expect(tile.data).toBeInstanceOf(Int16Array);
    expect([tile.data[0], tile.data[31 * 32]]).toEqual([5000, 5031]);
  });
});

describe("missing zones", () => {
  it("reads a store with no metadata as a missing store, not a failure", async () => {
    const err = await openZarr(memoryStore(new Map()), "canopy_height").catch((e) => e);
    expect(isMissingStore(err)).toBe(true);
    expect(isMissingStore(new Error("boom"))).toBe(false);
  });
});

describe("ECHOSAT layer", () => {
  const base: ExplorerState = {
    visible: ["echosat-canopy-height"], opacity: {}, year: 2020, month: "2023-06", basemap: "satellite",
    inspect: false, view: { lon: -3, lat: 42, zoom: 6 }, controlsOpen: false,
  };

  afterEach(() => {
    setPreparingState(null);
    buildDeckLayers({ ...base, visible: [] }, {}, 6);
    disposeDropped();
    setViewBounds(null);
  });

  it("is a 2018-2024 layer with a year index into its time dimension", () => {
    expect(def.years).toEqual([2018, 2019, 2020, 2021, 2022, 2023, 2024]);
    expect(yearIndex(def, 2018)).toBe(0);
    expect(yearIndex(def, 2024)).toBe(6);
    expect(() => yearIndex(def, 2025)).toThrow(/2025/);
  });

  it("draws one layer per zone in view, each on its zone's store, selecting the year's time index", () => {
    setViewBounds([-8, 40, 2, 44]);
    const layers = buildDeckLayers(base, {}, 6);
    expect(layers.map((l) => l.id.split(":").pop()).sort()).toEqual(["29N", "30N", "31N"]);
    for (const l of layers) {
      const props = l.props as unknown as { selection: object; source: { url: string | URL } };
      expect(props.selection).toEqual({ time: 2 });
      expect(String(props.source.url)).toBe(`https://data.source.coop/epoch/echosat/v1/echosat.zarr/${l.id.split(":").pop()}`);
    }
    expect(frameLayerIds(base, 6).sort()).toEqual(layers.map((l) => l.id).sort());
  });

  it("snaps a year past the data to 2024", () => {
    setViewBounds([-5, 40, -1, 44]);
    const [l] = buildDeckLayers({ ...base, year: 2025 }, {}, 6);
    expect((l.props as unknown as { selection: object }).selection).toEqual({ time: 6 });
  });

  it("draws nothing below its minimum zoom or with no zone in view", () => {
    setViewBounds([-5, 40, -1, 44]);
    expect(buildDeckLayers(base, {}, def.minZoom - 1)).toHaveLength(0);
    setViewBounds([0, 86, 10, 89]);
    expect(buildDeckLayers(base, {}, 6)).toHaveLength(0);
  });
});
