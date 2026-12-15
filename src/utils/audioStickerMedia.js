import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const MAX_EXEC_BUFFER = 10 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 60000;
const MAX_ANIMATED_WEBP_BYTES = 490000;
const MAX_STATIC_WEBP_BYTES = 450 * 1024;
const ROUNDED_CORNER_BASE_RADIUS = 34;
export const MAX_SOUND_STICKER_SECONDS = 15;

function createTempFilePath(prefix, extension) {
  const randomPart = Math.floor(Math.random() * 1e6);
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${process.pid}-${randomPart}.${extension}`);
}

async function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
    }
  } catch (_) {}
}

/**
 * Executa o FFmpeg gravando em arquivo temporário, lê o Buffer resultante
 * e garante a remoção do arquivo temporário em bloco finally.
 */
async function runFfmpegToBuffer(prefix, extension, args) {
  const outputPath = createTempFilePath(prefix, extension);
  try {
    await execFileAsync(ffmpegPath, [...args, outputPath], {
      maxBuffer: MAX_EXEC_BUFFER,
      timeout: FFMPEG_TIMEOUT_MS
    });
    return await fs.promises.readFile(outputPath);
  } finally {
    await safeUnlink(outputPath);
  }
}

function parseDurationSeconds(stderr) {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!match) return 0;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) ? total : 0;
}

/**
 * Sonda um arquivo de mídia usando apenas `ffmpeg -i` (sem depender de ffprobe).
 * @param {string} inputPath
 * @returns {Promise<{ hasVideo: boolean, hasAudio: boolean, durationSeconds: number }>}
 */
export async function probeMediaInfo(inputPath) {
  let stderr = '';
  let probeError = null;

  try {
    const result = await execFileAsync(ffmpegPath, ['-i', inputPath], {
      maxBuffer: MAX_EXEC_BUFFER,
      timeout: FFMPEG_TIMEOUT_MS
    });
    stderr = result.stderr || '';
  } catch (err) {
    probeError = err;
    stderr = err?.stderr || '';
  }

  const hasVideo = /Stream #\d+:\d+.*:\s*Video:/.test(stderr);
  const hasAudio = /Stream #\d+:\d+.*:\s*Audio:/.test(stderr);

  if (!hasVideo && !hasAudio) {
    throw probeError || new Error(`Não foi possível identificar fluxos de mídia em: ${inputPath}`);
  }

  return {
    hasVideo,
    hasAudio,
    durationSeconds: parseDurationSeconds(stderr)
  };
}

/**
 * Extrai a faixa de áudio em formato OGG/Opus limitada a `maxSeconds`.
 * Rejeita com Error('NO_AUDIO_STREAM') caso o arquivo não possua áudio.
 * @param {string} inputPath
 * @param {number} [maxSeconds=15]
 * @returns {Promise<Buffer>}
 */
export async function extractOggOpusAudio(inputPath, maxSeconds = MAX_SOUND_STICKER_SECONDS) {
  const info = await probeMediaInfo(inputPath);
  if (!info.hasAudio) {
    throw new Error('NO_AUDIO_STREAM');
  }

  return runFfmpegToBuffer('stickersom-audio', 'ogg', [
    '-y',
    '-i', inputPath,
    '-vn',
    '-map', '0:a:0',
    '-t', String(maxSeconds),
    '-c:a', 'libopus',
    '-b:a', '48k',
    '-vbr', 'on',
    '-compression_level', '10',
    '-frame_duration', '20',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'voip',
    '-avoid_negative_ts', 'make_zero',
    '-map_metadata', '-1'
  ]);
}

/**
 * Gera máscara PNG em escala de cinza (`size`×`size`) com cantos arredondados
 * para composição alfa via `alphamerge` no FFmpeg.
 * @param {number} size
 * @returns {Promise<string>}
 */
async function createRoundedMaskFile(size) {
  const radius = Math.max(1, Math.round((size * ROUNDED_CORNER_BASE_RADIUS) / 512));
  const maskPath = createTempFilePath(`stickersom-mask-${size}`, 'png');
  const svg = `<svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#ffffff"/></svg>`;
  await sharp(Buffer.from(svg)).grayscale().png().toFile(maskPath);
  return maskPath;
}

/**
 * Monta o filtro FFmpeg que preenche o fundo `size`×`size` com o próprio conteúdo
 * ampliado e desfocado, centraliza a mídia original sem cortes e recorta os cantos
 * pela máscara informada no input 1.
 */
function buildBlurStickerFilter({ size, fps = null, blurRadius = 18, bgFps = null }) {
  const prepSteps = [];
  if (fps) {
    prepSteps.push(`fps=${fps}`);
  }
  prepSteps.push('setsar=1');

  const throttleBg = Boolean(fps && bgFps && bgFps < fps);
  const bgSteps = [];
  if (throttleBg) {
    bgSteps.push(`fps=${bgFps}`);
  }
  bgSteps.push(
    `scale=${size}:${size}:force_original_aspect_ratio=increase`,
    `crop=${size}:${size}:(iw-${size})/2:(ih-${size})/2`,
    `boxblur=${blurRadius}:2`
  );
  if (throttleBg) {
    bgSteps.push(`fps=${fps}`);
  }

  return [
    `[0:v]${prepSteps.join(',')},split=2[bg_src][fg_src]`,
    `[bg_src]${bgSteps.join(',')}[bg]`,
    `[fg_src]scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto${throttleBg ? ':eof_action=repeat' : ''},format=rgba[comp]`,
    '[1:v]format=gray[alpha]',
    `[comp][alpha]alphamerge${fps ? '=shortest=1' : ''}`
  ].join(';');
}

function isAnimatedWebpBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 21 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP' &&
    buf.subarray(12, 16).toString('ascii') === 'VP8X' &&
    (buf[20] & 0x02) !== 0
  );
}

function estimateNextPassBytes(prevBytes, prevPass, nextPass) {
  const sizeRatio = Math.pow(nextPass.size / prevPass.size, 1.5);
  const fpsRatio = nextPass.fps / prevPass.fps;
  const qRatio = Math.pow((nextPass.qscale + 20) / (prevPass.qscale + 20), 0.55);
  return prevBytes * sizeRatio * fpsRatio * qRatio;
}

/**
 * Seleciona a sequência de perfis de compressão priorizando 30 fps com máxima nitidez
 * conforme a duração efetiva, mantendo o WebP animado abaixo de 490 KB.
 * @param {number} effectiveSeconds
 * @returns {Array<{ size: number, fps: number, qscale: number }>}
 */
function selectAnimatedStickerPasses(effectiveSeconds) {
  if (effectiveSeconds <= 6.5) {
    return [
      { size: 512, fps: 30, qscale: 55 },
      { size: 448, fps: 30, qscale: 42 },
      { size: 384, fps: 30, qscale: 35 },
      { size: 320, fps: 30, qscale: 28 },
      { size: 256, fps: 30, qscale: 22 },
      { size: 256, fps: 24, qscale: 20 }
    ];
  }

  if (effectiveSeconds <= 11.5) {
    return [
      { size: 512, fps: 30, qscale: 45 },
      { size: 384, fps: 30, qscale: 32 },
      { size: 320, fps: 30, qscale: 26 },
      { size: 256, fps: 30, qscale: 22 },
      { size: 224, fps: 30, qscale: 18 },
      { size: 192, fps: 30, qscale: 14 },
      { size: 192, fps: 24, qscale: 14 }
    ];
  }

  return [
    { size: 512, fps: 30, qscale: 40 },
    { size: 384, fps: 30, qscale: 28 },
    { size: 320, fps: 30, qscale: 24 },
    { size: 256, fps: 30, qscale: 20 },
    { size: 224, fps: 30, qscale: 16 },
    { size: 192, fps: 30, qscale: 13 },
    { size: 160, fps: 30, qscale: 10 },
    { size: 160, fps: 30, qscale: 5 },
    { size: 192, fps: 24, qscale: 12 }
  ];
}

/**
 * Converte vídeo para figurinha WebP animada (até `maxSeconds`),
 * com fundo desfocado (otimizado a 1–2 fps para liberar bitrate ao vídeo principal)
 * e cantos arredondados, priorizando 30 fps com máxima nitidez via `libwebp_anim`.
 * @param {string} inputPath
 * @param {number} [maxSeconds=15]
 * @returns {Promise<Buffer>}
 */
export async function convertVideoToSoundStickerWebp(inputPath, maxSeconds = MAX_SOUND_STICKER_SECONDS) {
  let effectiveSeconds = maxSeconds;
  try {
    const info = await probeMediaInfo(inputPath);
    if (info.durationSeconds > 0) {
      effectiveSeconds = Math.min(info.durationSeconds, maxSeconds);
    }
  } catch (_) {}

  const passes = selectAnimatedStickerPasses(effectiveSeconds);
  const bgFps = effectiveSeconds <= 6.5 ? 2 : 1;

  const masksBySize = new Map();
  let lastBuffer = null;
  let lastMeasured = null;

  try {
    for (let idx = 0; idx < passes.length; idx++) {
      const pass = passes[idx];

      // Pula passes intermediários que matematicamente ainda estourariam muito o teto de 490 KB
      if (lastMeasured && idx < passes.length - 1) {
        const estimatedBytes = estimateNextPassBytes(lastMeasured.bytes, lastMeasured.pass, pass);
        if (estimatedBytes > MAX_ANIMATED_WEBP_BYTES * 1.25) {
          continue;
        }
      }

      let maskPath = masksBySize.get(pass.size);
      if (!maskPath) {
        maskPath = await createRoundedMaskFile(pass.size);
        masksBySize.set(pass.size, maskPath);
      }

      const blurRadius = Math.max(6, Math.round((pass.size * 18) / 512));
      const vf = buildBlurStickerFilter({ size: pass.size, fps: pass.fps, blurRadius, bgFps });
      const encodeWithCodec = (codec) => runFfmpegToBuffer('stickersom-anim', 'webp', [
        '-y',
        '-ss', '00:00:00',
        '-t', String(maxSeconds),
        '-i', inputPath,
        '-framerate', String(pass.fps),
        '-loop', '1',
        '-i', maskPath,
        '-filter_complex', vf,
        '-vcodec', codec,
        '-loop', '0',
        '-t', String(maxSeconds),
        '-qscale', String(pass.qscale),
        '-preset', 'picture',
        '-an',
        '-vsync', '0'
      ]);

      let buffer;
      try {
        buffer = await encodeWithCodec('libwebp_anim');
        // Vídeos 100% estáticos (quadros idênticos) são colapsados em 1 quadro pelo libwebp_anim;
        // nesse caso gera via libwebp para preservar o container WebP animado.
        if (!isAnimatedWebpBuffer(buffer)) {
          buffer = await encodeWithCodec('libwebp');
        }
      } catch (_) {
        buffer = await encodeWithCodec('libwebp');
      }

      lastBuffer = buffer;
      lastMeasured = { bytes: buffer.length, pass };
      if (buffer.length <= MAX_ANIMATED_WEBP_BYTES) {
        return buffer;
      }
    }

    return lastBuffer;
  } finally {
    for (const maskPath of masksBySize.values()) {
      await safeUnlink(maskPath);
    }
  }
}

/**
 * Converte imagem estática para figurinha WebP 512x512 com fundo desfocado,
 * mídia inteira centralizada e cantos arredondados, reduzindo qualidade se
 * exceder 450 KB.
 * @param {string} inputPath
 * @returns {Promise<Buffer>}
 */
export async function convertImageToSoundStickerWebp(inputPath) {
  const qualities = [85, 60, 35];
  const maskPath = await createRoundedMaskFile(512);
  const vf = buildBlurStickerFilter({ size: 512 });

  let lastBuffer = null;
  try {
    for (const quality of qualities) {
      const buffer = await runFfmpegToBuffer('stickersom-img', 'webp', [
        '-y',
        '-i', inputPath,
        '-i', maskPath,
        '-filter_complex', vf,
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-quality', String(quality),
        '-preset', 'picture',
        '-an'
      ]);

      lastBuffer = buffer;
      if (buffer.length <= MAX_STATIC_WEBP_BYTES) {
        return buffer;
      }
    }

    return lastBuffer;
  } finally {
    await safeUnlink(maskPath);
  }
}
