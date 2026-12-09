import { WebMercatorViewport } from "@deck.gl/core";
import { RasterTileset2D } from "@developmentseed/deck.gl-raster";
import * as zarr from "zarrita";
import { describe, expect, it } from "vitest";
import { layerById } from "../catalog";
import { buildLut } from "./colormap";
import {
  finestLevel,
  HANSEN_CHUNK,
  HANSEN_SHARD,
  locate,
  openZarr,
  readPoint,
  readTile,
  shardKey,
  withArrayAssets,
  type AsyncStore,
} from "./zarr";

// --- a Hansen-shaped store in memory ---------------------------------------

const LEVELS = 12;
const PIXEL = 0.00025;
const shapeAt = (level: number): [number, number] => {
  let [rows, cols] = [560_000, 1_440_000];
  for (let i = 0; i < level; i++) [rows, cols] = [Math.ceil(rows / 2), Math.ceil(cols / 2)];
  return [rows, cols];
};

const groupAttrs = {
  "proj:code": "EPSG:4326",
  "spatial:dimensions": ["y", "x"],
  multiscales: {
    layout: Array.from({ length: LEVELS }, (_, level) => ({
      asset: String(level),
      ...(level ? { derived_from: String(level - 1) } : {}),
      transform: { scale: level ? [2, 2] : [1, 1], translation: [0, 0] },
      "spatial:transform": [PIXEL * 2 ** level, 0, -180, 0, -PIXEL * 2 ** level, 80],
      "spatial:shape": shapeAt(level),
    })),
    resampling_method: "mode",
  },
};

const arrayMeta = (shape: number[]) => ({
  zarr_format: 3,
  node_type: "array",
  shape,
  data_type: "uint8",
  chunk_grid: { name: "regular", configuration: { chunk_shape: [HANSEN_SHARD, HANSEN_SHARD] } },
  chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
  fill_value: 0,
  codecs: [
    {
      name: "sharding_indexed",
      configuration: {
        chunk_shape: [HANSEN_CHUNK, HANSEN_CHUNK],
        codecs: [{ name: "bytes", configuration: { endian: "little" } }, { name: "zstd", configuration: { level: 9, checksum: false } }],
        index_codecs: [{ name: "bytes", configuration: { endian: "little" } }, { name: "crc32c" }],
        index_location: "end",
      },
    },
  ],
  dimension_names: ["y", "x"],
  attributes: {},
});

const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

function rootMeta(array: string) {
  const metadata: Record<string, unknown> = {};
  for (let level = 0; level < LEVELS; level++) {
    metadata[String(level)] = { zarr_format: 3, node_type: "group", attributes: {} };
    metadata[`${level}/${array}`] = arrayMeta(shapeAt(level));
  }
  return {
    zarr_format: 3,
    node_type: "group",
    attributes: groupAttrs,
    consolidated_metadata: { kind: "inline", must_understand: false, metadata },
  };
}

type Request = { key: string; range?: { offset: number; length: number } | { suffixLength: number } };

/** An async store over a map of objects that records every request. */
function memoryStore(files: Map<string, Uint8Array>) {
  const requests: Request[] = [];
  const store = {
    async get(key: string) {
      requests.push({ key });
      return files.get(key);
    },
    async getRange(key: string, range: NonNullable<Request["range"]>) {
      requests.push({ key, range });
      const bytes = files.get(key);
      if (!bytes) return undefined;
      return "suffixLength" in range ? bytes.slice(bytes.length - range.suffixLength) : bytes.slice(range.offset, range.offset + range.length);
    },
  };
  return { store: store as unknown as AsyncStore, requests };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32c(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

type Zstd = { fromConfig(c: object): { encode(d: Uint8Array): Uint8Array | Promise<Uint8Array> } };

/** A shard in the sharding_indexed layout: zstd inner chunks, then the (offset, length) index and its crc32c. */
async function buildShard(chunks: Map<string, Uint8Array>): Promise<Uint8Array> {
  const zstd = (await zarr.registry.get("zstd")!()) as unknown as Zstd;
  const codec = zstd.fromConfig({ id: "zstd", level: 9 });
  const perShard = HANSEN_SHARD / HANSEN_CHUNK;
  const index = new DataView(new ArrayBuffer(perShard * perShard * 16));
  for (let i = 0; i < index.byteLength; i += 8) index.setBigUint64(i, 2n ** 64n - 1n, true);
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const [at, raw] of chunks) {
    const [r, c] = at.split(",").map(Number);
    const packed = await codec.encode(raw);
    const slot = (r * perShard + c) * 16;
    index.setBigUint64(slot, BigInt(offset), true);
    index.setBigUint64(slot + 8, BigInt(packed.length), true);
    parts.push(packed);
    offset += packed.length;
  }
  const indexBytes = new Uint8Array(index.buffer);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32c(indexBytes), true);
  return Uint8Array.from([...parts.flatMap((p) => [...p]), ...indexBytes, ...crc]);
}

/** Value at (row, col) within a chunk of the synthetic pattern. */
const pattern = (r: number, c: number) => (r * 7 + c) % 251;
const chunkOf = () => Uint8Array.from({ length: HANSEN_CHUNK * HANSEN_CHUNK }, (_, i) => pattern(Math.floor(i / HANSEN_CHUNK), i % HANSEN_CHUNK));

const lonOf = (col: number) => -180 + (col + 0.5) * PIXEL;
const latOf = (row: number) => 80 - (row + 0.5) * PIXEL;

async function lossyearStore() {
  // Chunk (1, 2) of shard (0, 0) holds the pattern; every other chunk is absent.
  const shard = await buildShard(new Map([["1,2", chunkOf()]]));
  const files = new Map<string, Uint8Array>([
    ["/zarr.json", json(rootMeta("lossyear"))],
    [shardKey(0, "lossyear", [0, 0]), shard],
  ]);
  return { ...memoryStore(files), shardBytes: shard.length };
}

// --- tests -------------------------------------------------------------------

describe("multiscales metadata", () => {
  it("points every level's asset at the array inside its group", () => {
    const attrs = withArrayAssets(groupAttrs, "lossyear");
    const assets = (attrs.multiscales as { layout: { asset: string }[] }).layout.map((l) => l.asset);
    expect(assets).toEqual(Array.from({ length: LEVELS }, (_, i) => `${i}/lossyear`));
    expect((groupAttrs.multiscales.layout[0] as { asset: string }).asset).toBe("0");
  });

  it("rejects attributes without a layout", () => {
    expect(() => withArrayAssets({}, "lossyear")).toThrow(/multiscales/);
  });

  it("takes the finest level's grid", () => {
    expect(finestLevel(groupAttrs)).toEqual({ transform: [PIXEL, 0, -180, 0, -PIXEL, 80], shape: [560_000, 1_440_000] });
  });

  it("halves the shape at each level, rounding up", () => {
    expect(shapeAt(1)).toEqual([280_000, 720_000]);
    expect(shapeAt(11)).toEqual([274, 704]);
  });
});

describe("locate", () => {
  const level = finestLevel(groupAttrs);

  it("puts the north-west pixel in chunk and shard (0, 0)", () => {
    expect(locate(level, lonOf(0), latOf(0))).toEqual({ row: 0, col: 0, chunk: [0, 0], shard: [0, 0] });
  });

  it("counts chunks of 400 pixels and shards of 10,000", () => {
    expect(locate(level, lonOf(799), latOf(399))).toMatchObject({ chunk: [0, 1], shard: [0, 0] });
    expect(locate(level, lonOf(800), latOf(400))).toMatchObject({ chunk: [1, 2], shard: [0, 0] });
    expect(locate(level, lonOf(9999), latOf(9999))).toMatchObject({ chunk: [24, 24], shard: [0, 0] });
    expect(locate(level, lonOf(10_000), latOf(10_000))).toMatchObject({ chunk: [25, 25], shard: [1, 1] });
  });

  it("finds the south-east pixel", () => {
    expect(locate(level, lonOf(1_439_999), latOf(559_999))).toEqual({
      row: 559_999,
      col: 1_439_999,
      chunk: [1399, 3599],
      shard: [55, 143],
    });
  });

  it("is null outside the grid (80N to 60S)", () => {
    expect(locate(level, 180, 0)).toBeNull();
    expect(locate(level, -180.001, 0)).toBeNull();
    expect(locate(level, 0, 80.001)).toBeNull();
    expect(locate(level, 0, -60.001)).toBeNull();
    expect(locate(level, NaN, 0)).toBeNull();
  });

  it("names the shard object by its shard coordinates", () => {
    expect(shardKey(0, "lossyear", [2, 3])).toBe("/0/lossyear/c/2/3");
  });
});

describe("level selection", () => {
  async function levelAt(zoom: number, lat = 0, lon = 20) {
    const { store } = await lossyearStore();
    const { source } = await openZarr(store, "lossyear");
    const tileset = new RasterTileset2D({ tileSize: 256, minZoom: 0, maxZoom: 24 } as never, source.tilesetDescriptor);
    const viewport = new WebMercatorViewport({ longitude: lon, latitude: lat, zoom, width: 1280, height: 800 });
    const tiles = tileset.getTileIndices({ viewport, minZoom: 0, maxZoom: 24 } as never);
    return { z: Math.max(...tiles.map((t) => t.z)) };
  }

  it("opens the 12 levels, finest first in the source", async () => {
    const { store } = await lossyearStore();
    const { source } = await openZarr(store, "lossyear");
    expect(source.levels.map((a) => a.shape)).toEqual(Array.from({ length: LEVELS }, (_, i) => shapeAt(i)));
    expect(source.levels.map((a) => a.chunks[0])).toEqual(Array(LEVELS).fill(HANSEN_CHUNK));
  });

  it("uses the coarsest level for the whole world and the finest zoomed in", async () => {
    expect((await levelAt(0)).z).toBe(0);
    expect((await levelAt(16)).z).toBe(LEVELS - 1);
  });

  it("never picks a coarser level as the map zooms in", async () => {
    const zs: number[] = [];
    for (let zoom = 0; zoom <= 16; zoom++) zs.push((await levelAt(zoom)).z);
    expect(zs).toEqual([...zs].sort((a, b) => a - b));
    expect(new Set(zs).size).toBeGreaterThan(6);
  });
});

describe("reading a synthetic shard", () => {
  it("decodes a zstd inner chunk through the shard index", async () => {
    const { store } = await lossyearStore();
    const opened = await openZarr(store, "lossyear");
    // Pixel (row 450, col 900) is (50, 100) inside chunk (1, 2).
    expect(await readPoint(opened, lonOf(900), latOf(450))).toEqual([pattern(50, 100)]);
    expect(await readPoint(opened, lonOf(1199), latOf(799))).toEqual([pattern(399, 399)]);
  });

  it("reads a chunk missing from the shard as the fill value 0", async () => {
    const { store } = await lossyearStore();
    expect(await readPoint(await openZarr(store, "lossyear"), lonOf(5), latOf(5))).toEqual([0]);
  });

  it("reads a shard missing from the store as the fill value 0", async () => {
    const { store, requests } = await lossyearStore();
    expect(await readPoint(await openZarr(store, "lossyear"), lonOf(20_005), latOf(5))).toEqual([0]);
    expect(requests.some((r) => r.key === shardKey(0, "lossyear", [0, 2]))).toBe(true);
  });

  it("is null outside the grid without reading a shard", async () => {
    const { store, requests } = await lossyearStore();
    const opened = await openZarr(store, "lossyear");
    const before = requests.length;
    expect(await readPoint(opened, 0, -61)).toBeNull();
    expect(requests).toHaveLength(before);
  });

  it("reads the shard index once, then one range per chunk", async () => {
    const { store, requests, shardBytes } = await lossyearStore();
    const opened = await openZarr(store, "lossyear");
    await readPoint(opened, lonOf(900), latOf(450));
    await readPoint(opened, lonOf(901), latOf(451));
    await readPoint(opened, lonOf(5), latOf(5));
    const key = shardKey(0, "lossyear", [0, 0]);
    const ranges = requests.filter((r) => r.key === key).map((r) => r.range!);
    // A 25 x 25 index of (offset, length) uint64 pairs plus its 4-byte crc32c, then the chunk's own range.
    const indexBytes = 25 * 25 * 16 + 4;
    expect(ranges.filter((r) => "suffixLength" in r)).toEqual([{ suffixLength: indexBytes }]);
    const chunks = ranges.filter((r): r is { offset: number; length: number } => "offset" in r);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toEqual(chunks[1]);
    expect(chunks[0].offset + chunks[0].length).toBeLessThanOrEqual(shardBytes - indexBytes);
    // The whole shard is never requested.
    expect(requests.every((r) => r.range || !r.key.includes("/c/"))).toBe(true);
  });

  it("reads the metadata of all 12 levels with one request", async () => {
    const { store, requests } = await lossyearStore();
    await openZarr(store, "lossyear");
    expect(requests).toEqual([{ key: "/zarr.json" }]);
  });

  it("returns a tile's rows and columns as uint8", async () => {
    const { store } = await lossyearStore();
    const { source } = await openZarr(store, "lossyear");
    const tile = await readTile(source.levels[0] as zarr.Array<"uint8">, [zarr.slice(400, 800), zarr.slice(800, 1200)]);
    expect([tile.width, tile.height, tile.data.length]).toEqual([400, 400, 160_000]);
    expect(tile.data).toBeInstanceOf(Uint8Array);
    expect(tile.data[0]).toBe(pattern(0, 0));
    expect(tile.data[399 * 400 + 399]).toBe(pattern(399, 399));
  });

  it("clips a tile at the edge of a coarse level", async () => {
    const { store } = await lossyearStore();
    const { source } = await openZarr(store, "lossyear");
    const [rows, cols] = shapeAt(11);
    const tile = await readTile(source.levels[11] as zarr.Array<"uint8">, [zarr.slice(0, rows), zarr.slice(400, cols)]);
    expect([tile.height, tile.width]).toEqual([274, 304]);
    expect(tile.data.every((v) => v === 0)).toBe(true);
  });
});

describe("Hansen colour maps", () => {
  const lut = (id: string) => {
    const def = layerById(id)!;
    return buildLut(def.legend, def.nodata);
  };
  const rgba = (bytes: Uint8Array, v: number) => Array.from(bytes.slice(v * 4, v * 4 + 4));

  // The colour table written into the COGs: yellow (2001) through red to purple (2025).
  const reference = (year: number) => {
    const stops = [[255, 255, 102], [255, 140, 0], [220, 20, 60], [128, 0, 128]];
    const t = ((year - 1) / 24) * (stops.length - 1);
    const i = Math.min(Math.floor(t), stops.length - 2);
    return stops[i].map((a, k) => Math.round(a + (stops[i + 1][k] - a) * (t - i)));
  };

  it("lossyear: 0 and out-of-range values are transparent, each year has its own colour", () => {
    const bytes = lut("hansen-lossyear");
    expect(bytes[3]).toBe(0);
    for (let v = 26; v < 256; v++) expect(bytes[v * 4 + 3]).toBe(0);
    for (let year = 1; year <= 25; year++) {
      const [r, g, b, a] = rgba(bytes, year);
      expect(a).toBe(255);
      // Python rounds halves to even, Math.round up: at most one step apart.
      [r, g, b].forEach((ch, k) => expect(Math.abs(ch - reference(year)[k])).toBeLessThanOrEqual(1));
    }
    expect(rgba(bytes, 1)).toEqual([255, 255, 102, 255]);
    expect(rgba(bytes, 25)).toEqual([128, 0, 128, 255]);
  });

  it("treecover2000: 0 is transparent, 1..100 run light to dark green", () => {
    const bytes = lut("hansen-treecover2000");
    expect(bytes[3]).toBe(0);
    for (let v = 101; v < 256; v++) expect(bytes[v * 4 + 3]).toBe(0);
    expect(rgba(bytes, 1)).toEqual([217, 240, 163, 255]);
    expect(rgba(bytes, 100)).toEqual([0, 104, 55, 255]);
    for (let v = 2; v <= 100; v++) expect(bytes[v * 4 + 1]).toBeLessThanOrEqual(bytes[(v - 1) * 4 + 1]);
  });

  it("gain: only 1 is drawn, in blue", () => {
    const bytes = lut("hansen-gain");
    expect(rgba(bytes, 0)[3]).toBe(0);
    expect(rgba(bytes, 1)).toEqual([0, 102, 255, 255]);
    expect(rgba(bytes, 2)[3]).toBe(0);
  });

  it("datamask: 0 is transparent, land is grey, water is blue", () => {
    const bytes = lut("hansen-datamask");
    expect(rgba(bytes, 0)[3]).toBe(0);
    expect(rgba(bytes, 1)).toEqual([190, 190, 190, 255]);
    expect(rgba(bytes, 2)).toEqual([0, 92, 230, 255]);
    expect(rgba(bytes, 3)[3]).toBe(0);
  });
});
