import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-outbound-'));
process.env.ZYLOS_DIR = root;
const { DATA_DIR } = await import('../src/lib/config.js');
const { createSendHandler, SOCKET_PATH, startSendServer, TOKEN_FILE } = await import('../src/lib/ipc.js');
const endpoint = 'test@s.whatsapp.net|type:p2p';
const group = 'whatsapp:dm-test';
const stageId = 'a'.repeat(32);
const stageDir = path.join(DATA_DIR, '.c4-outbound', stageId);
const workspace = path.join(root, 'workspace');
const script = fileURLToPath(new URL('../scripts/send.js', import.meta.url));
const events = [];
let server;

const image = { kind: 'image', path: `/zylos/data/.c4-outbound/${stageId}/image.png`, name: 'image.png' };
const file = { kind: 'file', path: path.join(workspace, 'resolved.pdf'), name: 'original.pdf' };
const packet = (content, attachments) => ({
  version: 1, c4_id: 1, channel: 'whatsapp', endpoint_id: endpoint, session_group: group, content,
  ...(attachments ? { attachments } : {}),
});

function send(input, args = [], env = process.env) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script, ...args], { env, timeout: 10_000 }, error => {
      if (error) reject(error);
      else resolve();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

async function read(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

before(async () => {
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(stageDir, image.name), 'image data');
  fs.writeFileSync(file.path, 'document data');
  fs.writeFileSync(TOKEN_FILE, 'outbound-test-token', { mode: 0o600 });
  const handler = createSendHandler({
    sendText: async (chatId, text) => { events.push({ chatId, text }); },
    sendImage: async (chatId, filePath, caption, options, upload) => {
      events.push(upload ? { chatId, caption, data: await read(upload.stream) } : { chatId, filePath });
    },
    sendDocument: async (chatId, filePath, name, options, upload) => {
      events.push({ chatId, name, data: upload && await read(upload.stream) });
    },
  });
  server = startSendServer({ onRequest: handler });
  for (let i = 0; !fs.existsSync(SOCKET_PATH) && i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(fs.existsSync(SOCKET_PATH));
});

after(() => {
  server?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('accepts argv and a version 1 packet without attachments', async () => {
  await send(undefined, [endpoint, 'argv text']);
  await send(packet('stdin text'));
  await send(packet(`[MEDIA:image]${image.path}`));
  assert.deepEqual(events.splice(0), [
    { chatId: 'test@s.whatsapp.net', text: 'argv text' },
    { chatId: 'test@s.whatsapp.net', text: 'stdin text' },
    { chatId: 'test@s.whatsapp.net', filePath: path.join(stageDir, image.name) },
  ]);
  await assert.rejects(send({ ...packet('bad'), version: 2 }), /Invalid WhatsApp C4 delivery packet/);
  assert.deepEqual(events, []);
});

test('sends the staged image and its caption over the shared resident socket', async () => {
  const delivery = packet('image caption', [image]);
  const sandboxRoot = path.join(root, 'sandbox');
  fs.mkdirSync(path.join(sandboxRoot, 'components'), { recursive: true });
  fs.symlinkSync(DATA_DIR, path.join(sandboxRoot, 'components/whatsapp'));
  await send(delivery, [], { ...process.env, ZYLOS_DIR: sandboxRoot, HOME: path.join(root, 'isolated-home') });
  assert.deepEqual(events.splice(0), [{ chatId: 'test@s.whatsapp.net', caption: 'image caption', data: 'image data' }]);
});

test('sends ten documents in order with original names and no empty text', async () => {
  const files = Array.from({ length: 10 }, (_, index) => ({ ...file, name: `original-${index}.pdf` }));
  const delivery = packet('', files);
  await send(delivery);
  assert.deepEqual(events.splice(0), files.map(({ name }) => ({
    chatId: 'test@s.whatsapp.net', name, data: 'document data',
  })));
});

test('sends text before a document and preserves the original filename', async () => {
  await send(packet('document body', [file]));
  assert.deepEqual(events.splice(0), [
    { chatId: 'test@s.whatsapp.net', text: 'document body' },
    { chatId: 'test@s.whatsapp.net', name: file.name, data: 'document data' },
  ]);
});

test('rejects invalid lists and inaccessible files before any send', async () => {
  const restricted = path.join(workspace, 'restricted.pdf');
  fs.writeFileSync(restricted, 'private', { mode: 0o000 });
  const inaccessible = [path.join(workspace, 'missing.pdf'), workspace];
  if (process.getuid?.() !== 0) inaccessible.push(restricted);
  for (const invalid of inaccessible) {
    const delivery = packet('body', [image, { ...file, path: invalid }]);
    await assert.rejects(send(delivery), /Cannot open WhatsApp attachment/);
    assert.deepEqual(events, []);
  }
  for (const attachments of [[], Array.from({ length: 11 }, () => image), [{ ...file, path: '/tmp/../tmp/file' }]]) {
    await assert.rejects(send(packet('invalid', attachments)), /Invalid WhatsApp C4 attachment list/);
  }
  await assert.rejects(send(packet('mismatched staged name', [{ ...image, name: 'other.png' }])),
    /Cannot open WhatsApp attachment/);
  assert.deepEqual(events, []);
});
