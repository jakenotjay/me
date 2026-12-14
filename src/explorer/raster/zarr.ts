import { ZarrSource, type GetTileDataOptions, type SliceInput } from "@developmentseed/deck.gl-zarr";
import * as zarr from "zarrita";
import { epsgResolver, lonLatToCrs } from "../proj";

/** Edge in pixels of an inner chunk and of a shard in the Hansen stores (25 x 25 chunks per shard). */
export const HANSEN_CHUNK = 400;
export const HANSEN_SHARD = 10_000;

/** Element types the explorer's tile and point reads handle. */
export type ZarrDtype = "uint8" | "int16";
export type Size2D = [height: number, width: number];

export type ZarrTileOptions = GetTileDataOptions;
type Attrs = Record<string, unknown>;
type LayoutItem = Attrs & { asset: string; "spatial:transform"?: number[]; "spatial:shape"?: number[] };

const layoutOf = (attrs: Attrs): LayoutItem[] => {
  const layout = (attrs.multiscales as { layout?: LayoutItem[] } | undefined)?.layout;
  if (!Array.isArray(layout) || layout.length === 0) throw new Error("zarr: no multiscales layout");
  return layout;
};

/**
 * The multiscales layout names each level's group (`0`, `1`, ...), and the array is inside it under the layer's
 * name, but ZarrSource opens `asset` as an array. Point every asset at `<level>/<array>`.
 */
export function withArrayAssets(attrs: Attrs, array: string): Attrs {
  const layout = layoutOf(attrs).map((item) => ({ ...item, asset: `${item.asset}/${array}` }));
  return { ...attrs, multiscales: { ...(attrs.multiscales as object), layout } };
}

export type Level0 = { transform: number[]; shape: [number, number] };

const finestItem = (attrs: Attrs): LayoutItem => {
  const pixel = (i: LayoutItem) => Math.abs(i["spatial:transform"]?.[0] ?? Infinity);
  return layoutOf(attrs).reduce((a, b) => (pixel(b) < pixel(a) ? b : a));
};

/** Geometry of the finest level: `spatial:transform` as [a, b, c, d, e, f] and `spatial:shape` as [rows, cols]. */
export function finestLevel(attrs: Attrs): Level0 {
  const { "spatial:transform": transform, "spatial:shape": shape } = finestItem(attrs);
  if (!transform || !shape) throw new Error("zarr: level without spatial:transform or spatial:shape");
  return { transform, shape: [shape[0], shape[1]] };
}

export type Located = { row: number; col: number; chunk: [number, number]; shard: [number, number] };

/** Pixel, inner chunk and shard (all as [row, col]) containing the CRS point (x, y) on a north-up level; null outside it. */
export function locate(
  level: Level0,
  x: number,
  y: number,
  chunk: Size2D = [HANSEN_CHUNK, HANSEN_CHUNK],
  shard: Size2D = [HANSEN_SHARD, HANSEN_SHARD],
): Located | null {
  const [a, , c, , e, f] = level.transform;
  const col = Math.floor((x - c) / a);
  const row = Math.floor((y - f) / e);
  if (!Number.isFinite(col) || !Number.isFinite(row)) return null;
  if (col < 0 || row < 0 || row >= level.shape[0] || col >= level.shape[1]) return null;
  return {
    row,
    col,
    chunk: [Math.floor(row / chunk[0]), Math.floor(col / chunk[1])],
    shard: [Math.floor(row / shard[0]), Math.floor(col / shard[1])],
  };
}

/** Store key of shard (row, col): the default v3 key encoding for a level's array. */
export const shardKey = (level: number, array: string, [row, col]: [number, number]) => `/${level}/${array}/c/${row}/${col}`;

export type AsyncStore = Parameters<typeof zarr.withMaybeConsolidatedMetadata>[0];
export type OpenedZarr = {
  source: ZarrSource;
  level0: Level0;
  array: string;
  /** EPSG code of the store's CRS (4326 without `proj:code`). */
  crs: number;
  /** Inner chunk and shard shape of the finest level's array, as [rows, cols]. */
  chunk: Size2D;
  shard: Size2D;
};

/** A store or node that does not exist (a UTM zone with no data), as opposed to a failed request. */
export function isMissingStore(err: unknown): boolean {
  return zarr.isZarritaError(err, "NotFoundError");
}

const crsOf = (attrs: Attrs): number => {
  const m = /^EPSG:(\d+)$/.exec(String(attrs["proj:code"] ?? ""));
  return m ? Number(m[1]) : 4326;
};

type ArrayJson = { chunk_grid?: { configuration?: { chunk_shape?: number[] } }; codecs?: { name: string }[] };

/** Outer chunk (the shard, for a sharded array) as [rows, cols], from the array's own metadata. */
async function shardShape(store: AsyncStore, path: string, yIndex: number, xIndex: number, chunk: Size2D): Promise<Size2D> {
  const bytes = await store.get(`${path}/zarr.json` as never);
  const meta = bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as ArrayJson) : undefined;
  const outer = meta?.chunk_grid?.configuration?.chunk_shape;
  if (!outer || !meta?.codecs?.some((c) => c.name === "sharding_indexed")) return chunk;
  return [outer[yIndex], outer[xIndex]];
}

const stores = new Map<string, zarr.FetchStore>();
/**
 * One store per URL: ZarrLayer restarts its tiles when handed a new one. Shard indexes
 * are read with a suffix range, which source.coop serves, instead of a HEAD then a range.
 */
export function storeFor(url: string): zarr.FetchStore {
  let store = stores.get(url);
  if (!store) stores.set(url, (store = new zarr.FetchStore(url, { useSuffixRequest: true })));
  return store;
}

const opened = new WeakMap<object, Promise<OpenedZarr>>();

/**
 * Open a Hansen store once per store object: its consolidated metadata (one request), the source for the
 * layer, and the finest level's geometry for point reads. The source keeps each level's array, and with it
 * the shard indexes already read, so every layer and read on the store shares them.
 */
export function openZarr(store: AsyncStore, array: string): Promise<OpenedZarr> {
  let p = opened.get(store);
  if (!p) {
    p = (async () => {
      const consolidated = await zarr.withMaybeConsolidatedMetadata(store, { format: "v3" });
      const root = await zarr.open.v3(zarr.root(consolidated), { kind: "group" });
      const attrs = root.attrs as Attrs;
      const source = await ZarrSource.open(root, { geoZarrMetadata: withArrayAssets(attrs, array), epsgResolver });
      const [yIndex, xIndex] = source.spatialDims.map((d) => source.dimensionNames.indexOf(d));
      const finest = source.levels[0];
      const chunk: Size2D = [finest.chunks[yIndex], finest.chunks[xIndex]];
      const path = root.resolve(`${finestItem(attrs).asset}/${array}`).path;
      const shard = await shardShape(consolidated, path, yIndex, xIndex, chunk);
      return { source, level0: finestLevel(attrs), array, crs: crsOf(attrs), chunk, shard };
    })();
    opened.set(store, p);
    p.catch(() => opened.delete(store));
  }
  return p;
}

/** Read the slice of one tile: rows x cols of a (possibly time-pinned) array; absent chunks read as the fill value. */
export async function readTile<D extends ZarrDtype>(
  arr: zarr.Array<D>,
  sliceSpec: SliceInput[],
  signal?: AbortSignal,
): Promise<{ data: Uint8Array | Int16Array; width: number; height: number }> {
  const chunk = await zarr.get(arr, sliceSpec, { opts: { signal } });
  const [height, width] = chunk.shape;
  return { data: chunk.data as Uint8Array | Int16Array, width, height };
}

export type PointOptions = {
  /** Index for each non-spatial dimension, such as `{ time: 3 }`. */
  selection?: Record<string, number>;
  /** Multiply the stored value by this. */
  scale?: number;
  /** Stored values that read as no data (null). */
  nodata?: readonly number[];
};

/**
 * The value at the CRS point (x, y) from the finest level, as a one-element band list; null outside the grid
 * or on a `nodata` value.
 */
export async function readPoint(
  { source, level0, chunk, shard }: OpenedZarr,
  x: number,
  y: number,
  signal?: AbortSignal,
  { selection = {}, scale, nodata = [] }: PointOptions = {},
): Promise<number[] | null> {
  const at = locate(level0, x, y, chunk, shard);
  if (!at) return null;
  const [rowDim, colDim] = source.spatialDims;
  const spec: SliceInput[] = source.dimensionNames.map((dim) => {
    if (dim === rowDim) return zarr.slice(at.row, at.row + 1);
    if (dim === colDim) return zarr.slice(at.col, at.col + 1);
    if (!(dim in selection)) throw new Error(`zarr: no selection for dimension "${dim}"`);
    return selection[dim];
  });
  const { data } = await readTile(source.levels[0] as zarr.Array<ZarrDtype>, spec, signal);
  if (nodata.includes(data[0])) return null;
  return [scale === undefined ? data[0] : data[0] * scale];
}

/** The value at lon/lat; the point is projected into the store's CRS first. */
export async function readZarrPoint(
  url: string,
  array: string,
  lon: number,
  lat: number,
  signal?: AbortSignal,
  options?: PointOptions,
): Promise<number[] | null> {
  signal?.throwIfAborted();
  const opened = await openZarr(storeFor(url), array);
  const [x, y] = lonLatToCrs(opened.crs, lon, lat);
  return readPoint(opened, x, y, signal, options);
}

/**
 * Every index along `dim` at the CRS point (x, y), in stored units: one read, so the shard index is fetched once
 * and the chunks load in parallel. Null outside the grid.
 */
export async function readPointSeries(
  { source, level0, chunk, shard }: OpenedZarr,
  x: number,
  y: number,
  dim: string,
  signal?: AbortSignal,
): Promise<number[] | null> {
  const at = locate(level0, x, y, chunk, shard);
  if (!at) return null;
  const [rowDim, colDim] = source.spatialDims;
  const spec: SliceInput[] = source.dimensionNames.map((d) => {
    if (d === rowDim) return zarr.slice(at.row, at.row + 1);
    if (d === colDim) return zarr.slice(at.col, at.col + 1);
    if (d === dim) return null;
    throw new Error(`zarr: no selection for dimension "${d}"`);
  });
  const { data } = await readTile(source.levels[0] as zarr.Array<ZarrDtype>, spec, signal);
  return Array.from(data);
}

/** The series along `dim` at lon/lat in stored units; the point is projected into the store's CRS first. */
export async function readZarrSeries(
  url: string,
  array: string,
  dim: string,
  lon: number,
  lat: number,
  signal?: AbortSignal,
): Promise<number[] | null> {
  signal?.throwIfAborted();
  const opened = await openZarr(storeFor(url), array);
  const [x, y] = lonLatToCrs(opened.crs, lon, lat);
  return readPointSeries(opened, x, y, dim, signal);
}
