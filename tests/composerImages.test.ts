import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ImageAttachment } from '../shared/types.ts';
import { pastedImages, type Transfer } from '../web/imageFiles.ts';
import { ApiError } from '../web/api.ts';
import { toAgent, toChannel } from '../web/imageUploaders.ts';
import { addImages as addWith, attachReason, clearImages, failureLines, imagesIn, removeImage, retryImage, UPLOAD_TIMEOUT_MS, type ImageUploader } from '../web/imageUploads.ts';

/** As the composer adds them; a small PNG needs no preparing (prepareImage passes it through). */
const addImages = (key: string, files: File[], uploader: ImageUploader) => addWith(key, files, uploader, async file => file);

// ACH-235: a pasted screenshot attaches; one the server does not answer for stops spinning after
// UPLOAD_TIMEOUT_MS and says "Couldn't attach: <reason>" with Retry and Remove, never an endless spinner.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

/** What a macOS screenshot puts on the clipboard: one PNG called image.png, and no text. */
function screenshotClipboard(): Transfer {
  const file = new File([PNG], 'image.png', { type: 'image/png' });
  return {
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
    files: [file],
    getData: () => '',
  };
}

function attachment(id: string): ImageAttachment {
  return { id: `${id}.png`, name: 'pasted-image.png', mediaType: 'image/png', size: PNG.length };
}

/** Lets settled promises run their callbacks (setImmediate is left real). */
async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise(resolve => setImmediate(resolve));
}

/** An upload that only ends when the test says, or when its signal gives it up. */
function heldUploader() {
  const calls: { resolve: (a: ImageAttachment) => void; signal?: AbortSignal }[] = [];
  const uploader: ImageUploader = (_image, _name, signal) => new Promise((resolve, reject) => {
    calls.push({ resolve, signal });
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
  });
  return { calls, uploader };
}

let n = 0;
const listKey = () => `test-${++n}`;

/** The "Couldn't attach" lines the composer shows under its images (AttachFailures adds Retry and Remove to each). */
function shown(key: string): string {
  return failureLines(imagesIn(key)).map(line => line.text).join('\n');
}

test('a pasted screenshot attaches', async () => {
  const key = listKey();
  const files = pastedImages(screenshotClipboard());
  assert.equal(files.length, 1);
  const names: string[] = [];
  addImages(key, files, async (_image, name) => { names.push(name); return attachment('a'); });
  assert.equal(imagesIn(key).length, 1, 'the chip shows at once');
  await flush();
  const [image] = imagesIn(key);
  assert.deepEqual(image.attachment, attachment('a'));
  assert.equal(image.error, undefined);
  assert.deepEqual(names, ['pasted-image.png'], 'a screenshot gets a real name');
  assert.equal(shown(key), '', 'no failure line');
  clearImages(key);
});

test('a server that does not answer: after the timeout the image says it could not attach, and Retry attaches it', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const key = listKey();
  const held = heldUploader();
  addImages(key, pastedImages(screenshotClipboard()), held.uploader);
  await flush();
  assert.equal(held.calls.length, 1);
  t.mock.timers.tick(UPLOAD_TIMEOUT_MS - 1);
  await flush();
  assert.equal(imagesIn(key)[0].error, undefined, 'still uploading just before the timeout');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(held.calls[0].signal?.aborted, true, 'the request itself is given up');
  assert.equal(imagesIn(key)[0].error, "server didn't answer");
  assert.equal(imagesIn(key)[0].attachment, undefined);
  assert.equal(shown(key), "Couldn't attach: server didn't answer");
  assert.equal(failureLines(imagesIn(key))[0].key, imagesIn(key)[0].key, 'its Retry and Remove act on this image');

  retryImage(key, imagesIn(key)[0].key);
  assert.equal(imagesIn(key)[0].error, undefined, 'Retry shows it uploading again');
  await flush();
  assert.equal(held.calls.length, 2, 'the same file goes again');
  held.calls[1].resolve(attachment('b'));
  await flush();
  assert.deepEqual(imagesIn(key)[0].attachment, attachment('b'));
  assert.equal(shown(key), '');
  clearImages(key);
});

test('an upload that ignores being given up still stops spinning at the timeout, and its late answer changes nothing', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const key = listKey();
  const late: ((a: ImageAttachment) => void)[] = [];
  let next: 'hang' | 'answer' = 'hang';
  addImages(key, pastedImages(screenshotClipboard()), () => (next === 'hang' ? new Promise(resolve => late.push(resolve)) : Promise.resolve(attachment('second'))));
  await flush();
  t.mock.timers.tick(UPLOAD_TIMEOUT_MS);
  await flush();
  assert.equal(imagesIn(key)[0].error, "server didn't answer");
  next = 'answer';
  retryImage(key, imagesIn(key)[0].key);
  await flush();
  assert.deepEqual(imagesIn(key)[0].attachment, attachment('second'));
  // The first try's answer arrives at last: the image keeps the second.
  late[0](attachment('first'));
  await flush();
  assert.deepEqual(imagesIn(key)[0].attachment, attachment('second'));
  clearImages(key);
});

test('a refused upload says why at once, with Retry; Remove takes it away and a late answer does not bring it back', async () => {
  const key = listKey();
  addImages(key, pastedImages(screenshotClipboard()), async () => { throw new ApiError(413, 'Images can be up to 3.75 MB.'); });
  await flush();
  assert.equal(imagesIn(key)[0].error, 'Images can be up to 3.75 MB');
  assert.equal(shown(key), "Couldn't attach: Images can be up to 3.75 MB");

  const other = listKey();
  const held = heldUploader();
  addImages(other, pastedImages(screenshotClipboard()), held.uploader);
  await flush();
  removeImage(other, imagesIn(other)[0].key);
  held.calls[0].resolve(attachment('gone'));
  await flush();
  assert.deepEqual(imagesIn(other), []);
  clearImages(key);
});

test('several failed images each get a line that names them', async () => {
  const key = listKey();
  const files = [new File([PNG], 'one.png', { type: 'image/png' }), new File([PNG], 'two.png', { type: 'image/png' })];
  addImages(key, files, async () => { throw new TypeError('Failed to fetch'); });
  await flush();
  assert.equal(shown(key), "Couldn't attach one.png: server didn't answer\nCouldn't attach two.png: server didn't answer");
  clearImages(key);
});

test('what a failure is called', () => {
  assert.equal(attachReason(Object.assign(new Error('aborted'), { name: 'AbortError' })), "server didn't answer");
  assert.equal(attachReason(new TypeError('Failed to fetch')), "server didn't answer");
  assert.equal(attachReason(new ApiError(502, 'Request failed (502).')), "server didn't answer");
  assert.equal(attachReason(new ApiError(415, 'Attach a PNG, JPEG, GIF or WebP image.')), 'Attach a PNG, JPEG, GIF or WebP image');
  assert.equal(attachReason(new Error('shot.heic could not be read. Attach a PNG, JPEG, GIF or WebP image.')), 'shot.heic could not be read. Attach a PNG, JPEG, GIF or WebP image');
});

test('a channel upload given up at the timeout ends the request itself, as an agent upload does', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // fetch, as the browser's: it never answers here, and rejects once its signal aborts.
  const requests: { url: string; signal?: AbortSignal | null }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    requests.push({ url, signal: init?.signal });
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }))));
  });
  const channel = listKey();
  const agent = listKey();
  addImages(channel, pastedImages(screenshotClipboard()), toChannel('c1'));
  addImages(agent, pastedImages(screenshotClipboard()), toAgent('a1'));
  await flush();
  assert.deepEqual(requests.map(r => r.url).sort(), ['/api/agents/a1/attachments', '/api/channels/c1/attachments']);
  assert.ok(requests.every(r => r.signal && !r.signal.aborted), 'each request carries a live signal');
  t.mock.timers.tick(UPLOAD_TIMEOUT_MS);
  await flush();
  assert.ok(requests.every(r => r.signal?.aborted), 'the requests themselves are aborted, so nothing is left to land later');
  assert.equal(imagesIn(channel)[0].error, "server didn't answer");
  assert.equal(imagesIn(agent)[0].error, "server didn't answer");
  clearImages(channel);
  clearImages(agent);
});
