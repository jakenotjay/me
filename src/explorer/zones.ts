export type Bbox = [west: number, south: number, east: number, north: number];
export type UtmZone = { name: string; epsg: number; bbox: Bbox };

const NORTH_MAX = 84;
const SOUTH_MIN = -80;

/** Every WGS84 UTM zone group (`30N`, `30S`, ...) with its EPSG code and lon/lat extent. */
export const UTM_ZONES: UtmZone[] = Array.from({ length: 60 }, (_, i) => i + 1).flatMap((z) => {
  const west = -180 + 6 * (z - 1);
  return [
    { name: `${z}N`, epsg: 32600 + z, bbox: [west, 0, west + 6, NORTH_MAX] as Bbox },
    { name: `${z}S`, epsg: 32700 + z, bbox: [west, SOUTH_MIN, west + 6, 0] as Bbox },
  ];
});

const byName = new Map(UTM_ZONES.map((z) => [z.name, z]));
export const zoneByName = (name: string): UtmZone | undefined => byName.get(name);

const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

/** Zone containing lon/lat (north takes the equator), or null outside 80S to 84N. */
export function zoneAt(lon: number, lat: number): UtmZone | null {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || lat > NORTH_MAX || lat < SOUTH_MIN) return null;
  const z = Math.min(60, Math.floor((wrapLon(lon) + 180) / 6) + 1);
  return byName.get(`${z}${lat >= 0 ? "N" : "S"}`) ?? null;
}

/** Zones intersecting a lon/lat box. A box wider than 360 degrees or crossing the antimeridian wraps. */
export function zonesInBounds([west, south, east, north]: Bbox): UtmZone[] {
  if (![west, south, east, north].every(Number.isFinite) || east < west) return [];
  const spans: [number, number][] = [];
  if (east - west >= 360) spans.push([-180, 180]);
  else {
    const w = wrapLon(west);
    const e = w + (east - west);
    if (e > 180) spans.push([w, 180], [-180, e - 360]);
    else spans.push([w, e]);
  }
  return UTM_ZONES.filter(
    (z) => z.bbox[1] < north && z.bbox[3] > south && spans.some(([w, e]) => z.bbox[0] < e && z.bbox[2] > w),
  );
}
