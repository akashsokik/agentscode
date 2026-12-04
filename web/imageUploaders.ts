/**
 * Where a composer's images upload: to an agent, or to a channel. Each passes the try's `signal` on
 * to the request, so a try given up after UPLOAD_TIMEOUT_MS (web/imageUploads.ts) really ends and
 * leaves no attachment behind for Retry to duplicate (ACH-235).
 */
import { api } from './api.ts';
import type { ImageUploader } from './imageUploads.ts';

export const toAgent = (agentId: string): ImageUploader => (image, name, signal) => api.attach(agentId, image, name, signal);

export const toChannel = (channelId: string): ImageUploader => (image, name, signal) => api.attachToChannel(channelId, image, name, signal);
