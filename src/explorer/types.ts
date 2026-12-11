export type ClassEntry = { value: number; label: string; color: string /* #RRGGBB */ };
export type Legend =
  | { kind: "classes"; classes: ClassEntry[]; note?: string }
  | {
      kind: "ramp"; colors: string[]; min: number; max: number; minLabel: string; maxLabel: string; note?: string;
      /** Whole values min..max each take their own colour on the ramp and anything else is transparent (no rescaling). */
      integer?: boolean;
    };
export type LayerGroup = "forty" | "tmf" | "hansen" | "echosat" | "other";
export type IndexName = "forty" | "tmf" | "natural-planted" | "surface-water";
export type LayerDef = {
  id: string; group: LayerGroup; title: string; description: string;
  /** Epoch's product page on source.coop, e.g. https://source.coop/epoch/jrc-tmf. */
  sourceUrl: string;
  /** The original publication the mirror was made from: who published it and where. */
  origin: { by: string; url: string };
  /** Licence and the paper to cite, shown in the layer's info. */
  citation?: { license: string; licenseUrl: string; text: string; url: string };
  /** Read from the GeoZarr store at `url()` instead of a COG; `array` is the array name inside each level's group. */
  zarr?: {
    array: string;
    /** `url()` holds one store per UTM zone group (`<url>/30N`), drawn and read by lon/lat. */
    utmZones?: boolean;
    /** Name of a non-spatial time dimension; the year picks its index in `years`. */
    time?: string;
    /** Metres per stored unit. Point reads return metres; the `nodata` values read as no data. */
    scale?: number;
    /** Stored values mapped onto 1..255 of the ramp (default: the legend's min and max). */
    range?: [number, number];
  };
  years?: number[]; months?: string[]; minZoom: number; maxNativeZoom?: number; index?: IndexName;
  /** Months the Pixel panel reads (can reach back further than `months`, which is what the map shows). */
  inspectMonths?: string[];
  inspectUrl?: (args: { id?: string; month?: string }) => string;
  url: (args: { id?: string; year?: number; month?: string }) => string;
  legend: Legend; render: "classes" | "forty-argmax" | "ramp" | "presence-below-z14";
  band?: number; nodata?: number[]; defaultOpacity: number;
};
export type IndexItem = { id: string; bbox: [number, number, number, number] };
