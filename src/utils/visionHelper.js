/**
 * visionHelper.js
 * Extrai, baixa e comprime imagens recebidas ou citadas no WhatsApp
 * para envio multimodal (image_url base64) ao modelo qwen/qwen3.8-27b na Groq.
 */

import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { extractContextInfo, unwrapMessageContent, toBuffer } from './viewOnceManager.js';

const MAX_RAW_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10 MB de proteção contra OOM
const TARGET_MAX_BYTES = 2.5 * 1024 * 1024; // Mantém o data URL bem abaixo do teto de 4 MB da Groq

function isUsableImageMessage(img, isViewOnceWrapper = false) {
  if (!img || typeof img !== 'object') return false;
  // Nunca extrai mídia de visualização única automaticamente (respeita permissão do /ver)
  if (isViewOnceWrapper || img.viewOnce) return false;
  return Boolean(img.url || img.directPath || img.mediaKey || img.jpegThumbnail);
}

/**
 * Verifica rapidamente se a própria mensagem contém uma imagem comum (não view-once).
 */
export function hasDirectImage(msg) {
  if (!msg?.message || typeof msg.message !== 'object') return false;
  const { content, isViewOnce } = unwrapMessageContent(msg.message);
  return isUsableImageMessage(content?.imageMessage, isViewOnce);
}

/**
 * Encontra a imagem relevante da mensagem:
 * 1. Imagem enviada na própria mensagem
 * 2. Imagem na mensagem citada (reply)
 * Ignora sempre imagens de visualização única.
 * @returns {{ imageMessage: Object, source: 'direct'|'quoted', caption: string } | null}
 */
export function extractImageTarget(msg) {
  if (!msg?.message || typeof msg.message !== 'object') return null;

  const { content: directContent, isViewOnce: directVO } = unwrapMessageContent(msg.message);
  if (isUsableImageMessage(directContent?.imageMessage, directVO)) {
    return {
      imageMessage: directContent.imageMessage,
      source: 'direct',
      caption: String(directContent.imageMessage.caption || '').trim()
    };
  }

  const contextInfo = extractContextInfo(msg);
  if (contextInfo?.quotedMessage && typeof contextInfo.quotedMessage === 'object') {
    const { content: quotedContent, isViewOnce: quotedVO } = unwrapMessageContent(contextInfo.quotedMessage);
    if (isUsableImageMessage(quotedContent?.imageMessage, quotedVO)) {
      return {
        imageMessage: quotedContent.imageMessage,
        source: 'quoted',
        caption: String(quotedContent.imageMessage.caption || '').trim()
      };
    }
  }

  return null;
}

async function readStreamToBuffer(stream, maxBytes = MAX_RAW_DOWNLOAD_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('IMAGE_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function compressToJpeg(rawBuffer, { maxDimension = 1024, quality = 78 } = {}) {
  try {
    const { default: sharp } = await import('sharp');
    let out = await sharp(rawBuffer)
      .rotate()
      .resize({
        width: maxDimension,
        height: maxDimension,
        fit: 'inside',
        withoutEnlargement: true
      })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();

    if (out.length > TARGET_MAX_BYTES) {
      out = await sharp(rawBuffer)
        .rotate()
        .resize({
          width: 768,
          height: 768,
          fit: 'inside',
          withoutEnlargement: true
        })
        .jpeg({ quality: 65, mozjpeg: true })
        .toBuffer();
    }

    return { buffer: out, mime: 'image/jpeg' };
  } catch (_) {
    return { buffer: rawBuffer, mime: 'image/jpeg' };
  }
}

/**
 * Baixa a imagem do WhatsApp, redimensiona/comprime com sharp e devolve um data URL base64.
 * Retorna null em caso de erro de download sem derrubar o fluxo da conversa.
 */
export async function downloadImageAsDataUrl(imageMessage, {
  maxDimension = 1024,
  quality = 78,
  downloadFn = downloadContentFromMessage
} = {}) {
  if (!imageMessage || typeof imageMessage !== 'object') return null;

  const mediaKey = toBuffer(imageMessage.mediaKey);
  const url = typeof imageMessage.url === 'string' && imageMessage.url.startsWith('https://')
    ? imageMessage.url
    : undefined;
  const directPath = typeof imageMessage.directPath === 'string' && imageMessage.directPath.length > 0
    ? imageMessage.directPath
    : undefined;

  let rawBuffer = null;

  if (mediaKey && mediaKey.length > 0 && (url || directPath)) {
    try {
      const stream = await downloadFn({ mediaKey, url, directPath }, 'image');
      rawBuffer = await readStreamToBuffer(stream);
    } catch (firstErr) {
      if (url && directPath) {
        try {
          const stream = await downloadFn({ mediaKey, directPath }, 'image');
          rawBuffer = await readStreamToBuffer(stream);
        } catch (secondErr) {
          console.warn('⚠️ [vision] Falha ao baixar imagem do WhatsApp:', secondErr?.message || firstErr?.message);
        }
      } else {
        console.warn('⚠️ [vision] Falha ao baixar imagem do WhatsApp:', firstErr?.message || firstErr);
      }
    }
  }

  // Fallback leve para thumbnail embutida se a mídia original tiver expirado
  if (!rawBuffer || rawBuffer.length === 0) {
    const thumb = toBuffer(imageMessage.jpegThumbnail);
    if (thumb && thumb.length >= 64) {
      rawBuffer = thumb;
    } else {
      return null;
    }
  }

  const { buffer, mime } = await compressToJpeg(rawBuffer, { maxDimension, quality });
  if (!buffer || buffer.length === 0 || buffer.length > 3 * 1024 * 1024) {
    return null;
  }

  return `data:${mime};base64,${buffer.toString('base64')}`;
}

/**
 * Monta conteúdo multimodal no padrão OpenAI/Groq quando houver imagem.
 */
export function buildMultimodalContent(text, imageDataUrl) {
  const cleanText = String(text || '').trim() || 'Olha essa imagem.';
  if (!imageDataUrl) return cleanText;
  return [
    { type: 'text', text: cleanText },
    { type: 'image_url', image_url: { url: imageDataUrl } }
  ];
}
