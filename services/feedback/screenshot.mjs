import sharp from "sharp";

// The client already flattens the selected file. Revalidate at the public boundary and only
// forward a new single-frame JPEG without the upload's filename, profiles or metadata.
sharp.cache(false);
sharp.concurrency(1);
const max = 1024 * 1024;

export async function normalizeScreenshot(encoded) {
  if (typeof encoded !== "string" || !encoded || encoded.length > Math.ceil(max / 3) * 4) return;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > max || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 ||
      bytes.at(-2) !== 255 || bytes.at(-1) !== 217 || bytes.toString("base64") !== encoded) return;
  try {
    const input = sharp(bytes, { limitInputPixels: 2560 * 1600, failOn: "warning", pages: 1 });
    const info = await input.metadata();
    if (info.format !== "jpeg" || info.width > 2560 || info.height > 1600 || (info.pages || 1) !== 1) return;
    const jpeg = await input.jpeg({ quality: 90 }).toBuffer();
    if (jpeg.length <= 2 * max) return jpeg;
  } catch {
    // Drop decoder diagnostics, which may contain attacker-controlled data.
  }
}
