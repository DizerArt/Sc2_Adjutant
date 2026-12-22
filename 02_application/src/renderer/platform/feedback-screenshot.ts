export type FeedbackScreenshot = {
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
};

const maxUpload = 1024 * 1024;

function encode(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob?.type === type ? resolve(blob) : reject(Error("image_encode")), type, quality);
  });
}

function base64(jpeg: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(Error("image_read"));
    reader.readAsDataURL(jpeg);
  });
}

async function checkSignature(file: File) {
  if (!file.size || file.size > 20 * 1024 * 1024) throw Error("image_size");
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const png = [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => header[i] === v);
  const jpeg = header[0] === 255 && header[1] === 216 && header[2] === 255;
  const webp = String.fromCharCode(...header.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...header.slice(8, 12)) === "WEBP";
  if (!png && !jpeg && !webp) throw Error("image_format");
}

// Always export pixels from a fresh canvas. The original file never crosses the bridge.
export async function prepareScreenshot(file: File): Promise<FeedbackScreenshot> {
  await checkSignature(file);
  const source = await createImageBitmap(file);
  try {
    if (!source.width || !source.height || source.width * source.height > 40_000_000) throw Error("image_size");
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw Error("image_canvas");
    for (const [width, height, quality] of [[2560, 1600, .92], [2560, 1600, .8], [1920, 1200, .78], [1280, 800, .76]]) {
      const ratio = Math.min(1, width / source.width, height / source.height);
      canvas.width = Math.max(1, Math.floor(source.width * ratio));
      canvas.height = Math.max(1, Math.floor(source.height * ratio));
      context.imageSmoothingQuality = "high";
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      const jpeg = await encode(canvas, "image/jpeg", quality);
      if (jpeg.size <= maxUpload) {
        return { data: await base64(jpeg), width: canvas.width, height: canvas.height, bytes: jpeg.size };
      }
    }
    throw Error("image_size");
  } finally {
    source.close();
  }
}

export function previewUrl(image: FeedbackScreenshot) {
  return "data:image/jpeg;base64," + image.data;
}

export async function copyScreenshot(image: FeedbackScreenshot) {
  const img = new Image();
  img.src = previewUrl(image);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("image_canvas");
  ctx.drawImage(img, 0, 0);
  const png = await encode(canvas, "image/png");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
