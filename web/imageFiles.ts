/**
 * Which image files a paste or a drop carries, and what to call them. No DOM types here, only their
 * shape, so node tests use the same code the composers do (ACH-235); attachments.ts re-exports it.
 */

/** What a paste's clipboardData or a drop's dataTransfer offers (a DataTransfer). */
export interface Transfer {
  readonly items?: ArrayLike<{ readonly kind: string; readonly type: string; getAsFile(): File | null }>;
  readonly files?: ArrayLike<File>;
  getData(format: string): string;
}

/** Matches MAX_IMAGE_BYTES in server/attachments.ts. */
export const MAX_IMAGE_BYTES = 3_750_000;
/** Matches MAX_IMAGES_PER_MESSAGE in server/attachments.ts. */
export const MAX_IMAGES = 4;

/** Image files in a clipboard or drop, in order. */
export function imageFiles(data: Transfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (!files.length) for (const file of Array.from(data.files ?? [])) if (file.type.startsWith('image/')) files.push(file);
  return files;
}

/**
 * The images a paste should attach. A screenshot or a copied image comes alone, and Finder puts the
 * file names beside the files. A spreadsheet or slide app puts a picture of the selection beside its
 * text, and then the text is what was meant, so nothing is attached.
 */
export function pastedImages(data: Transfer | null): File[] {
  const files = imageFiles(data);
  if (!files.length) return [];
  const text = data?.getData('text/plain').trim() ?? '';
  if (!text) return files;
  const names = new Set(files.map(f => f.name));
  return text.split(/\r?\n/).every(line => names.has(line.trim())) ? files : [];
}

/** A name for an image that came without one (screenshots paste as "image.png"). */
export function imageName(file: File): string {
  return file.name && file.name !== 'image.png' ? file.name : `pasted-image.${file.type.split('/')[1] || 'png'}`;
}
