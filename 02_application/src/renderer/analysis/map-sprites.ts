import type { Unit } from "./replay.js";
import { twoCellBuilding } from "./positions.js";

// Widths in terrain cells. Portraits have very different amounts of transparent
// padding. At overview scale compensate for tiny units, at detail scale keep the
// proportions of a worker, a depot, a production building and a town hall.
const town = /^(CommandCenter|OrbitalCommand|PlanetaryFortress|Hatchery|Lair|Hive|Nexus)(Flying)?$/;
const heavy = /Thor|Ultralisk|Colossus|Battlecruiser|Mothership|Carrier|BroodLord|Archon|Tempest/;
const light = /^(Marine|Reaper|Ghost|Zergling|Baneling|Larva|Broodling|LocustMP|Interceptor|Changeling)/;

export function diameter(unit: Unit, scale: number) {
  const size = (cells: number, min: number, max: number) =>
    Math.min(max, Math.max(min, cells * scale, min * .78 + scale * .7));
  if (/^CreepTumor|^SensorTower$/.test(unit.name)) return size(1.05, 9.5, 37);
  if (town.test(unit.name)) return size(5.1, 21, 166);
  if (unit.category === "building") return twoCellBuilding.test(unit.name) ? size(2, 12, 72) : size(3.05, 16, 106);
  if (unit.category === "worker") return size(.92, 9.5, 33);
  if (heavy.test(unit.name)) return size(2.12, 15, 73);
  if (light.test(unit.name) || unit.category === "other") return size(.96, 10.5, 36);
  return size(1.48, 13, 53);
}

type Sprite = { canvas: HTMLCanvasElement; extent: number };
type Texture = { source: HTMLCanvasElement; sprites: Map<string, Sprite> };
const textures = new WeakMap<HTMLImageElement, Texture>();
const pixels = 84;

function surface(size: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  return canvas.getContext("2d", { willReadFrequently: true })!;
}

// Only trusted, bundled PNGs reach this code. Measure the nontransparent pixels
// once, then use the same normalized source for every team and zoom level.
function texture(image: HTMLImageElement): Texture {
  const existing = textures.get(image);
  if (existing) return existing;
  const w = image.naturalWidth, h = image.naturalHeight;
  const ctx = surface(Math.max(w, h));
  ctx.drawImage(image, 0, 0);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  let left = w, top = h, right = -1, bottom = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (rgba[(y * w + x) * 4 + 3] < 40) continue;
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  const span = Math.max(right - left + 1, bottom - top + 1, 1);
  const factor = pixels / span;
  const source = surface(pixels);
  source.imageSmoothingQuality = "high";
  source.drawImage(image, (pixels - (left + right + 1) * factor) / 2,
    (pixels - (top + bottom + 1) * factor) / 2, w * factor, h * factor);
  const result = { source: source.canvas, sprites: new Map<string, Sprite>() };
  textures.set(image, result);
  return result;
}

// Dilate the PNG's alpha mask at atlas resolution. This keeps small cutouts
// and non-circular outlines crisp. No readbacks or per-frame shadow filters.
export function silhouette(image: HTMLImageElement, color: string, diameter: number): Sprite {
  const { source, sprites } = texture(image);
  const stroke = diameter < 15 ? 9 : diameter < 24 ? 6 : diameter < 42 ? 4 : diameter < 84 ? 3 : 2;
  const key = color + stroke;
  const existing = sprites.get(key);
  if (existing) return existing;
  const pad = 15, side = pixels + pad * 2;
  const mask = surface(side);
  const ctx = surface(side);
  function paintMask(radius: number, fill: string) {
    mask.clearRect(0, 0, side, side);
    for (let i = 0; i < 16; i++) {
      const angle = i * Math.PI / 8;
      mask.drawImage(source, pad + radius * Math.cos(angle), pad + radius * Math.sin(angle));
    }
    mask.globalCompositeOperation = "source-in";
    mask.fillStyle = fill;
    mask.fillRect(0, 0, side, side);
    mask.globalCompositeOperation = "source-over";
    ctx.drawImage(mask.canvas, 0, 0);
  }
  // A low, projected contact shadow, then a dark keyline under the team colour.
  ctx.setTransform(1, 0, -.44, .29, pad + 30, pad + 57);
  ctx.drawImage(source, 0, 0);
  ctx.resetTransform();
  ctx.globalCompositeOperation = "source-in";
  ctx.fillStyle = "rgba(0, 3, 10, .48)";
  ctx.fillRect(0, 0, side, side);
  ctx.globalCompositeOperation = "source-over";
  paintMask(stroke + Math.max(1, stroke * .35), "#020912");
  paintMask(stroke, color);
  ctx.drawImage(source, pad, pad);
  const sprite = { canvas: ctx.canvas, extent: side / pixels };
  sprites.set(key, sprite);
  return sprite;
}
