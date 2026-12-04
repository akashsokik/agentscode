import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../api.ts';
import { prepareImage } from '../attachments.ts';
import { addImages, clearImages, imagesIn, removeImage, retryImage, subscribeImages, type ImageUploader } from '../imageUploads.ts';

export { UPLOAD_TIMEOUT_MS, type ImageUploader, type PendingImage } from '../imageUploads.ts';

const toAgent = (agentId: string): ImageUploader => (image, name, signal) => api.attach(agentId, image, name, signal);

/**
 * The composer's images, and what can be done with them. `agentId` keys the list: an agent's id,
 * or any other draft key (a channel or thread composer's). Uploads go to that agent unless an
 * `uploader` says where else; it is read when images are added, so it need not be stable.
 */
export function useComposerImages(agentId: string, uploader?: ImageUploader) {
  const uploaderRef = useRef(uploader);
  uploaderRef.current = uploader;
  const images = useSyncExternalStore(subscribeImages, () => imagesIn(agentId));
  const [notice, setNotice] = useState<string | null>(null);

  const add = useCallback((files: File[]) => {
    setNotice(addImages(agentId, files, uploaderRef.current ?? toAgent(agentId), prepareImage));
  }, [agentId]);

  const retry = useCallback((key: string) => {
    setNotice(null);
    retryImage(agentId, key);
  }, [agentId]);

  const remove = useCallback((key: string) => {
    setNotice(null);
    removeImage(agentId, key);
  }, [agentId]);

  /** After a send: the images went with the message, failed ones included, so the box starts empty. */
  const clear = useCallback(() => {
    setNotice(null);
    clearImages(agentId);
  }, [agentId]);

  const ready = images.flatMap(image => (image.attachment ? [image.attachment] : []));
  const uploading = images.some(image => !image.attachment && !image.error);
  /** Images that could not attach; each gets its own "Couldn't attach" line with Retry and Remove. */
  const failed = images.filter(image => image.error);
  /** A notice about the box as a whole (too many images, not an image); an image's own failure is in `failed`. */
  const error = notice;
  return { images, ready, uploading, failed, error, add, retry, remove, clear, setNotice };
}
