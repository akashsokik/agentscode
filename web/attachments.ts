/**
 * Images for the composer: which files a paste or a drop carries, and getting each one under the
 * server's limits (server/attachments.ts) before it is uploaded.
 */

// Which files a paste or a drop carries, and their names, need no DOM: they live in imageFiles.ts
// (so node tests can use them, ACH-235) and are re-exported here for the composers.
export { imageFiles, imageName, MAX_IMAGE_BYTES, MAX_IMAGES, pastedImages } from './imageFiles.ts';
import { MAX_IMAGE_BYTES } from './imageFiles.ts';

const ACCEPTED = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** A shrunk image keeps this long edge, about what the models look at anyway. */
const MAX_EDGE = 2000;

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

/**
 * The bytes to upload: the file itself when the server takes it as it is, otherwise a PNG (or, when
 * that is still too big, a JPEG) drawn at most MAX_EDGE pixels on its long edge.
 */
export async function prepareImage(file: File): Promise<Blob> {
  if (ACCEPTED.has(file.type) && file.size <= MAX_IMAGE_BYTES) return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name || 'This image'} could not be read. Attach a PNG, JPEG, GIF or WebP image.`);
  }
  try {
    for (const edge of [MAX_EDGE, 1600, 1200]) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const [type, quality] of [['image/png', undefined], ['image/jpeg', 0.9], ['image/jpeg', 0.8]] as const) {
        const blob = await canvasBlob(canvas, type, quality);
        if (blob && blob.size <= MAX_IMAGE_BYTES) return blob;
      }
    }
  } finally {
    bitmap.close();
  }
  throw new Error(`${file.name || 'This image'} is too large to attach.`);
}
