import { LAYERS } from "../catalog";
import { toggleLayer, type ExplorerState, type Store } from "../state";
import type { LayerDef, LayerGroup } from "../types";
import { displayTitle, el } from "./dom";

const GROUPS: Array<{ id: LayerGroup; title: string }> = [
  { id: "forty", title: "Forest typology (ForTy)" },
  { id: "tmf", title: "JRC Tropical Moist Forests" },
  { id: "hansen", title: "Hansen Global Forest Change" },
  { id: "echosat", title: "ECHOSAT canopy height" },
  { id: "other", title: "Other Epoch datasets" },
];

const BASEMAPS: Array<{ id: ExplorerState["basemap"]; label: string }> = [
  { id: "satellite", label: "Satellite" },
  { id: "osm", label: "OpenStreetMap" },
  { id: "dark", label: "Dark" },
  { id: "none", label: "None" },
];

type Row = {
  def: LayerDef; check: HTMLInputElement; slider: HTMLInputElement; out: HTMLOutputElement; month?: HTMLSelectElement;
  /** Opens or closes the layer's info drop-down. */
  setOpen: (open: boolean) => void;
  /** Whether the layer was on at the last update, so the drop-down only moves when the layer is switched on or off. */
  wasOn?: boolean;
};

/** The right "Map & layers" card. Built once; later state changes only patch values in place. */
export function mountLayersCard(root: HTMLElement, store: Store): void {
  root.replaceChildren();
  const header = el("header");
  const close = el("button", "fold", "Close");
  close.type = "button";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => store.set({ controlsOpen: false }));
  header.append(el("h1", "", "Map & layers"), close);
  const body = el("div", "body");
  root.append(header, body);

  // Basemap
  body.append(el("h2", "", "Basemap"));
  const baseBox = el("div", "basemaps");
  const radios = BASEMAPS.map((b) => {
    const input = el("input");
    input.type = "radio";
    input.name = "basemap";
    input.value = b.id;
    input.addEventListener("change", () => input.checked && store.set({ basemap: b.id }));
    baseBox.append(el("label", "", [input, ` ${b.label}`]));
    return input;
  });
  body.append(baseBox);

  // Layers
  const rows = new Map<string, Row>();
  for (const g of GROUPS) {
    body.append(el("h2", "", g.title));
    for (const def of LAYERS.filter((l) => l.group === g.id)) {
      const { box, row } = buildRow(def, store);
      rows.set(def.id, row);
      body.append(box);
    }
  }

  body.append(
    el(
      "div",
      "credit",
      "Satellite imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community. Map data © OpenStreetMap contributors. Dark labels © Esri, HERE, Garmin.",
    ),
  );

  const update = (s: ExplorerState) => {
    root.hidden = !s.controlsOpen;
    for (const r of radios) r.checked = r.value === s.basemap;
    for (const [id, r] of rows) {
      const on = s.visible.includes(id);
      // Switching a layer on opens its info drop-down; switching it off closes it. In between, the user's own toggles stay.
      if (on !== r.wasOn) r.setOpen(on);
      r.wasOn = on;
      r.check.checked = on;
      const op = Math.round((s.opacity[id] ?? r.def.defaultOpacity) * 100);
      if (r.slider.value !== String(op)) r.slider.value = String(op);
      r.out.textContent = `${op}%`;
    }
  };
  store.subscribe(update);
  update(store.get());
}

function buildRow(def: LayerDef, store: Store): { box: HTMLElement; row: Row } {
  const box = el("div", "layer");
  const check = el("input");
  check.type = "checkbox";
  check.addEventListener("change", () => {
    store.set(toggleLayer(store.get(), def.id, check.checked));
  });
  const title = el("span", "ltitle", displayTitle(def.title));
  const label = el("label", "lname", [check, title]);
  if (def.id === "forty-v2") label.append(" ", el("span", "chip", "beta"));
  const info = el("button", "infobtn", "i");
  info.type = "button";
  info.setAttribute("aria-label", `About ${displayTitle(def.title)}`);
  info.setAttribute("aria-expanded", "false");
  const head = el("div", "lhead", [label, info]);

  const body = el("div", "layer-body");
  body.hidden = true;
  const setOpen = (open: boolean) => {
    body.hidden = !open;
    info.setAttribute("aria-expanded", String(open));
  };
  info.addEventListener("click", () => {
    setOpen(body.hidden);
  });

  const slider = el("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = "100";
  slider.setAttribute("aria-label", `${displayTitle(def.title)} opacity`);
  const out = el("output");
  slider.addEventListener("input", () => {
    store.set({ opacity: { ...store.get().opacity, [def.id]: Number(slider.value) / 100 } });
  });
  body.append(el("div", "ctl", [el("span", "k", "Opacity"), slider, out]));

  const ext = (href: string, text: string) => {
    const a = el("a", "", text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  };
  body.append(
    el("div", "note", def.description),
    el("div", "note", ["Source: ", ext(def.origin.url, def.origin.by)]),
  );
  const cite = def.citation;
  if (cite) body.append(el("div", "note", ["License: ", ext(cite.licenseUrl, cite.license), ". Cite: ", ext(cite.url, cite.text), "."]));
  body.append(el("div", "note", ["Read from ", ext(def.sourceUrl, "Epoch's source.coop mirror")]));

  box.append(head, body);
  return { box, row: { def, check, slider, out, setOpen } };
}
