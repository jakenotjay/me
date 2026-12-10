import { ZarrSource, type GetTileDataOptions, type SliceInput } from "@developmentseed/deck.gl-zarr";
import * as zarr from "zarrita";
import { epsgResolver } from "../proj";

/** Edge in pixels of an inner chunk and of a shard in the Hansen stores (25 x 25 chunks per shard). */
export const HANSEN_CHUNK = 400;
export const HANSEN_SHARD = 10_000;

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

/** Geometry of the finest level: `spatial:transform` as [a, b, c, d, e, f] and `spatial:shape` as [rows, cols]. */
export function finestLevel(attrs: Attrs): Level0 {
  const pixel = (i: LayoutItem) => Math.abs(i["spatial:transform"]?.[0] ?? Infinity);
  const best = layoutOf(attrs).reduce((a, b) => (pixel(b) < pixel(a) ? b : a));
  const { "spatial:transform": transform, "spatial:shape": shape } = best;
  if (!transform || !shape) throw new Error("zarr: level without spatial:transform or spatial:shape");
  return { transform, shape: [shape[0], shape[1]] };
}

export type Located = { row: number; col: number; chunk: [number, number]; shard: [number, number] };

/** Pixel, inner chunk and shard (all as [row, col]) containing lon/lat on a north-up level; null outside it. */
export function locate(level: Level0, lon: number, lat: number, chunk = HANSEN_CHUNK, shard = HANSEN_SHARD): Located | null {
  const [a, , c, , e, f] = level.transform;
  const col = Math.floor((lon - c) / a);
  const row = Math.floor((lat - f) / e);
  if (!Number.isFinite(col) || !Number.isFinite(row)) return null;
  if (col < 0 || row < 0 || row >= level.shape[0] || col >= level.shape[1]) return null;
  return {
    row,
    col,
    chunk: [Math.floor(row / chunk), Math.floor(col / chunk)],
    shard: [Math.floor(row / shard), Math.floor(col / shard)],
  };
}

/** Store key of shard (row, col): the default v3 key encoding for a level's array. */
export const shardKey = (level: number, array: string, [row, col]: [number, number]) => `/${level}/${array}/c/${row}/${col}`;

export type AsyncStore = Parameters<typeof zarr.withMaybeConsolidatedMetadata>[0];
export type OpenedZarr = { source: ZarrSource; level0: Level0; array: string };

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
      return { source, level0: finestLevel(attrs), array };
    })();
    opened.set(store, p);
    p.catch(() => opened.delete(store));
  }
  return p;
}

/** Read the slice of one tile: uint8 rows x cols, absent chunks as the fill value 0. */
export async function readTile(
  arr: zarr.Array<"uint8">,
  sliceSpec: SliceInput[],
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; width: number; height: number }> {
  const chunk = await zarr.get(arr, sliceSpec, { opts: { signal } });
  const [height, width] = chunk.shape;
  return { data: chunk.data as Uint8Array, width, height };
}

/** The value at lon/lat from the finest level, as a one-element band list; null outside the grid. */
export async function readPoint({ source, level0 }: OpenedZarr, lon: number, lat: number, signal?: AbortSignal): Promise<number[] | null> {
  const at = locate(level0, lon, lat);
  if (!at) return null;
  const { data } = await readTile(source.levels[0] as zarr.Array<"uint8">, [zarr.slice(at.row, at.row + 1), zarr.slice(at.col, at.col + 1)], signal);
  return [data[0]];
}

export async function readZarrPoint(url: string, array: string, lon: number, lat: number, signal?: AbortSignal): Promise<number[] | null> {
  signal?.throwIfAborted();
  return readPoint(await openZarr(storeFor(url), array), lon, lat, signal);
}
