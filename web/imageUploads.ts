/**
 * The composers' images while they upload (ACH-235): per composer, outside React, so switching tabs
 * keeps them and an upload that ends while the composer is closed still lands. Each try is given up
 * after UPLOAD_TIMEOUT_MS and the image then says it could not attach, with Retry. No DOM here: the
 * image is prepared by a function handed in (prepareImage in the app), so node tests run this code.
 * web/panes/useComposerImages.ts is the hook on top.
 */
import type { ImageAttachment } from '../shared/types.ts';
import { imageName, MAX_IMAGES } from './imageFiles.ts';

/** An image in the composer: uploading until it has an attachment, or failed with an error. */
export interface PendingImage {
  key: string;
  name: string;
  /** An object URL for the thumbnail, so it shows before the upload finishes. */
  preview: string;
  attachment?: ImageAttachment;
  /** Why it could not attach, short and plain: "Couldn't attach: <error>" says it, with Retry. */
  error?: string;
}

/** Sends one image's bytes to where the message will be posted, and returns its attachment. `signal` ends a try given up on. */
export type ImageUploader = (image: Blob, name: string, signal?: AbortSignal) => Promise<ImageAttachment>;

/**
 * How long one try to attach an image may take before it is given up (ACH-235, ACH-D190). A stalled
 * server once kept pasted images spinning for minutes; now they say they could not attach, with Retry.
 */
export const UPLOAD_TIMEOUT_MS = 20_000;

const lists = new Map<string, PendingImage[]>();
const listeners = new Set<() => void>();
const EMPTY: PendingImage[] = [];
/** Gets an image's bytes under the server's limits before upload (prepareImage). */
export type ImagePreparer = (file: File) => Promise<Blob>;

/** What each image was made from and where it goes, so Retry can send it again. */
const sources = new Map<string, { file: File; uploader: ImageUploader; prepare: ImagePreparer }>();
/** Each image's current try; an earlier try that ends late changes nothing. */
const tries = new Map<string, number>();

export function subscribeImages(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function change(listKey: string, next: (list: PendingImage[]) => PendingImage[]): void {
  const list = next(lists.get(listKey) ?? EMPTY);
  if (list.length) lists.set(listKey, list);
  else lists.delete(listKey);
  for (const listener of listeners) listener();
}

function patch(listKey: string, key: string, update: Partial<PendingImage>): void {
  change(listKey, list => list.map(image => {
    if (image.key !== key) return image;
    const next = { ...image, ...update };
    if ('error' in update && update.error === undefined) delete next.error;
    return next;
  }));
}

function forget(key: string): void {
  sources.delete(key);
  tries.delete(key);
}

/** The words after "Couldn't attach:": the server's or the image's own reason, or that the server did not answer. */
export function attachReason(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  const message = String((err as { message?: unknown } | null)?.message ?? '').trim().replace(/\.$/, '');
  // Given up after UPLOAD_TIMEOUT_MS, or no answer at all (offline, refused): no status.
  if ((err as { name?: unknown } | null)?.name === 'AbortError' || (err instanceof TypeError && typeof status !== 'number')) return "server didn't answer";
  if (typeof status === 'number' && (status >= 500 || status === 408)) return "server didn't answer";
  return message || "server didn't answer";
}

/**
 * The line under the images for each one that could not attach (ACH-235): "Couldn't attach: <reason>",
 * naming the image when more than one failed. Each is followed by Retry and Remove (AttachFailures).
 */
export function failureLines(images: readonly Pick<PendingImage, 'key' | 'name' | 'error'>[]): { key: string; text: string }[] {
  const failed = images.filter(image => image.error);
  return failed.map(image => ({ key: image.key, text: `Couldn't attach${failed.length > 1 ? ` ${image.name}` : ''}: ${image.error}` }));
}

async function upload(listKey: string, key: string): Promise<void> {
  const source = sources.get(key);
  if (!source) return;
  const attempt = (tries.get(key) ?? 0) + 1;
  tries.set(key, attempt);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  // The timeout covers preparing the image too, and ends the request itself.
  const givenUp = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Timed out.'), { name: 'AbortError' })), { once: true });
  });
  try {
    const attachment = await Promise.race([
      (async () => source.uploader(await source.prepare(source.file), lists.get(listKey)?.find(i => i.key === key)?.name ?? source.file.name, controller.signal))(),
      givenUp,
    ]);
    if (tries.get(key) === attempt) patch(listKey, key, { attachment, error: undefined });
  } catch (err) {
    if (tries.get(key) === attempt) patch(listKey, key, { error: attachReason(err) });
  } finally {
    clearTimeout(timer);
    // A try still preparing when it was given up ends against an aborted signal: nothing more is sent.
    givenUp.catch(() => {});
  }
}

// ---- the list: the hook (useComposerImages) wraps these; tests call them directly ----

/** A composer's images, the same array until they change. */
export function imagesIn(listKey: string): PendingImage[] {
  return lists.get(listKey) ?? EMPTY;
}

/** Adds images and starts their uploads. Returns a notice when some did not fit. */
export function addImages(listKey: string, files: File[], uploader: ImageUploader, prepare: ImagePreparer): string | null {
  if (!files.length) return null;
  const room = MAX_IMAGES - (lists.get(listKey)?.length ?? 0);
  const notice = files.length > room ? `Attach up to ${MAX_IMAGES} images per message.` : null;
  const taken = files.slice(0, Math.max(0, room));
  const pending = taken.map(file => ({ key: crypto.randomUUID(), name: imageName(file), preview: URL.createObjectURL(file) }));
  if (!pending.length) return notice;
  pending.forEach((image, i) => sources.set(image.key, { file: taken[i], uploader, prepare }));
  change(listKey, list => [...list, ...pending]);
  for (const image of pending) void upload(listKey, image.key);
  return notice;
}

/** An image that could not attach tries again, from the same file. */
export function retryImage(listKey: string, key: string): void {
  const image = lists.get(listKey)?.find(i => i.key === key);
  if (!image?.error || !sources.has(key)) return;
  patch(listKey, key, { error: undefined });
  void upload(listKey, key);
}

export function removeImage(listKey: string, key: string): void {
  forget(key);
  change(listKey, list => list.filter(image => {
    if (image.key === key) URL.revokeObjectURL(image.preview);
    return image.key !== key;
  }));
}

export function clearImages(listKey: string): void {
  for (const image of lists.get(listKey) ?? []) {
    URL.revokeObjectURL(image.preview);
    forget(image.key);
  }
  change(listKey, () => EMPTY);
}
