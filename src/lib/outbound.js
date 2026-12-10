import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { avoidSplittingMention } from './mentions.js';

const STAGED_PREFIX = '/zylos/data/.c4-outbound/';
const STAGED_FILE = /^([a-f0-9]{32})\/([^/]+)$/;
const MAX_ATTACHMENTS = 10;

function validC4Id(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id)
    && (id.length < 19 || id <= '9223372036854775807');
}

export function parseDelivery(raw) {
  return validateDelivery(JSON.parse(raw));
}

function validateDelivery(packet) {
  if (packet?.version !== 1 || packet.channel !== 'whatsapp'
    || typeof packet.endpoint_id !== 'string' || !packet.endpoint_id
    || typeof packet.session_group !== 'string' || typeof packet.content !== 'string'
    || !validC4Id(packet.c4_id)) {
    throw new Error('Invalid WhatsApp C4 delivery packet');
  }
  const hasAttachments = Object.hasOwn(packet, 'attachments');
  if (Object.keys(packet).length !== (hasAttachments ? 7 : 6)) {
    throw new Error('Invalid WhatsApp C4 delivery packet');
  }
  if (hasAttachments) {
    const { attachments } = packet;
    if (!Array.isArray(attachments) || !attachments.length || attachments.length > MAX_ATTACHMENTS
      || !attachments.every(isAttachment)) {
      throw new Error('Invalid WhatsApp C4 attachment list');
    }
  }
  return packet;
}

function isAttachment(attachment) {
  if (!attachment || Object.keys(attachment).length !== 3) return false;
  const { kind, path: file, name } = attachment;
  return (kind === 'image' || kind === 'file')
    && typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file
    && !file.endsWith('/') && !file.includes('\0')
    && typeof name === 'string' && name.length > 0 && !/[\/\0\r\n]/.test(name)
    && name !== '.' && name !== '..';
}

// Split at paragraph or line boundaries without breaking mentions.
export function chunkMessage(text, maxLen = 4000) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitAt = maxLen;
    const paragraph = remaining.lastIndexOf('\n\n', maxLen);
    if (paragraph > maxLen * 0.3) {
      splitAt = paragraph + 2;
    } else {
      const line = remaining.lastIndexOf('\n', maxLen);
      if (line > maxLen * 0.3) splitAt = line + 1;
    }
    splitAt = avoidSplittingMention(remaining, splitAt);
    chunks.push(remaining.substring(0, splitAt));
    remaining = remaining.substring(splitAt);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function stagedMediaPath(file, dataDir = DATA_DIR) {
  if (!file.startsWith(STAGED_PREFIX)) return null;
  const match = STAGED_FILE.exec(file.slice(STAGED_PREFIX.length));
  if (!match || match[2] === '.' || match[2] === '..') throw new Error('Invalid staged attachment path');
  return path.join(dataDir, '.c4-outbound', match[1], match[2]);
}

export async function openDeliveryAttachments(packet) {
  const { attachments } = validateDelivery(packet);
  if (!attachments) throw new Error('Missing WhatsApp C4 attachments');
  const files = [];
  try {
    for (const attachment of attachments) {
      const staged = stagedMediaPath(attachment.path);
      if (staged && path.basename(staged) !== attachment.name) throw new Error('Staged attachment name mismatch');
      const handle = await fs.open(staged ?? attachment.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      files.push({ ...attachment, handle });
      if (!(await handle.stat()).isFile()) throw new Error('Attachment must be a regular file');
      if (staged) {
        // Core stages on Linux. Check the opened file against the expected
        // host location, including all parent directories.
        const expected = path.join(await fs.realpath(DATA_DIR), path.relative(DATA_DIR, staged));
        if (await fs.realpath(`/proc/self/fd/${handle.fd}`) !== expected) {
          throw new Error('Staged attachment is outside its expected location');
        }
      }
    }
    return files;
  } catch (error) {
    await closeDeliveryAttachments(files);
    throw new Error('Cannot open WhatsApp attachment', { cause: error });
  }
}

export function closeDeliveryAttachments(files) {
  return Promise.all(files.map(({ handle }) => handle.close()));
}
