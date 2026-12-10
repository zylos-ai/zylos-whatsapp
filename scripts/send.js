#!/usr/bin/env node
/**
 * C4 Communication Bridge Interface for zylos-whatsapp
 *
 * Usage:
 *   ./send.js <endpoint_id> "message text"
 *   ./send.js <endpoint_id> "[MEDIA:image]/path/to/image.png"
 *   ./send.js <endpoint_id> "[MEDIA:file]/path/to/document.pdf"
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error
 */

import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'path';
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

import { getConfig } from '../src/lib/config.js';
import { sendText, sendImage, sendDocument } from '../src/lib/whatsapp.js';
import { requestSend, IpcUnavailableError, ATTACHMENT_TIMEOUT_MS } from '../src/lib/ipc.js';
import { parseDelivery, chunkMessage } from '../src/lib/outbound.js';

// Parse arguments
// Parse endpoint: chatId|type:group|msg:messageId
const ENDPOINT_KEYS = new Set(['type', 'root', 'parent', 'msg', 'thread']);

function parseEndpoint(endpoint) {
  const parts = endpoint.split('|');
  const result = { chatId: parts[0] };
  for (const part of parts.slice(1)) {
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      const key = part.substring(0, colonIdx);
      if (!ENDPOINT_KEYS.has(key)) continue;
      result[key] = part.substring(colonIdx + 1);
    }
  }
  return result;
}

// Check for media prefix
function parseMedia(text) {
  const imageMatch = text.match(/^\[MEDIA:image\](.+)$/);
  if (imageMatch) return { type: 'image', path: imageMatch[1].trim() };
  const fileMatch = text.match(/^\[MEDIA:file\](.+)$/);
  if (fileMatch) return { type: 'file', path: fileMatch[1].trim() };
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 || (args.length === 0 && process.stdin.isTTY)) {
    throw new Error('Usage: send.js <endpoint_id> <message> (or a C4 delivery packet on stdin)');
  }
  const packet = args.length === 0 ? parseDelivery(fs.readFileSync(0, 'utf8')) : null;
  const rawEndpoint = packet ? packet.endpoint_id : args[0];
  const message = packet ? packet.content : args.slice(1).join(' ');
  const config = getConfig();
  if (!config.enabled) {
    console.error('[whatsapp] Component disabled');
    process.exit(1);
  }

  const { chatId } = parseEndpoint(rawEndpoint);

  if (packet && Object.hasOwn(packet, 'attachments')) {
    await requestSend({ kind: 'attachments', packet }, { timeoutMs: ATTACHMENT_TIMEOUT_MS });
    console.log(`[whatsapp] Attachments sent to ${chatId} (via resident service)`);
    return;
  }
  const media = parseMedia(message);

  const chunks = media ? null : chunkMessage(message);

  // Preferred path: hand the send to the resident service, which already holds
  // the WhatsApp session. Opening a second Baileys connection here (the old
  // behaviour) makes WhatsApp treat the device as replaced and terminates the
  // resident listener's stream, so every outbound message used to knock the
  // receiver offline for several seconds.
  try {
    if (media) {
      await requestSend({ kind: media.type === 'image' ? 'image' : 'file', chatId, path: media.path });
      console.log(`[whatsapp] Media sent to ${chatId} (via resident service)`);
    } else {
      for (let i = 0; i < chunks.length; i++) {
        await requestSend({ kind: 'text', chatId, text: chunks[i] });
        if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 500));
      }
      console.log(`[whatsapp] Text sent to ${chatId} (${chunks.length} chunk(s), via resident service)`);
    }
    process.exit(0);
  } catch (err) {
    if (!(err instanceof IpcUnavailableError) || process.env.ZYLOS_DIR === '/zylos') {
      // The service answered, and it failed — retrying inline would create the
      // session conflict this path exists to avoid.
      console.error(`[whatsapp] Send failed: ${err.message}`);
      process.exit(1);
    }
    console.error(`[whatsapp] Resident service unavailable (${err.message}); connecting inline`);
  }

  // Fallback: no resident service (fresh install, service stopped, mid-restart).
  // Correct but disruptive if the service comes back up mid-send, so it is only
  // used when there is nothing to disrupt.
  try {
    const { connect, getConnectionState } = await import('../src/lib/whatsapp.js');

    if (getConnectionState() !== 'open') {
      await connect({});
      // Wait up to 15s for connection
      for (let i = 0; i < 30; i++) {
        if (getConnectionState() === 'open') break;
        await new Promise(r => setTimeout(r, 500));
      }
      if (getConnectionState() !== 'open') {
        console.error('[whatsapp] Failed to connect');
        process.exit(1);
      }
    }

    if (media) {
      if (media.type === 'image') {
        await sendImage(chatId, media.path);
      } else {
        await sendDocument(chatId, media.path);
      }
      console.log(`[whatsapp] Media sent to ${chatId} (inline)`);
    } else {
      for (const chunk of chunks) {
        await sendText(chatId, chunk);
        if (chunks.length > 1) await new Promise(r => setTimeout(r, 500));
      }
      console.log(`[whatsapp] Text sent to ${chatId} (${chunks.length} chunk(s), inline)`);
    }

    process.exit(0);
  } catch (err) {
    console.error(`[whatsapp] Send failed: ${err.message}`);
    process.exit(1);
  }
}

main().catch(error => {
  console.error(`[whatsapp] Send failed: ${error.message}`);
  process.exitCode = 1;
});
