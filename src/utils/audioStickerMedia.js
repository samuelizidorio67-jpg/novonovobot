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
function buildBlurStickerFilter({ size, fps = null, blurRadius = 18 }) {
  const prepSteps = [];
  if (fps) {
    prepSteps.push(`fps=${fps}`);
  }
  prepSteps.push('setsar=1');

  return [
    `[0:v]${prepSteps.join(',')},split=2[bg_src][fg_src]`,
    `[bg_src]scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}:(iw-${size})/2:(ih-${size})/2,boxblur=${blurRadius}:2[bg]`,
    `[fg_src]scale=${size}:${size}:force_original_aspect_ratio=decrease[fg]`,
    '[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto,format=rgba[comp]',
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

/**
 * Seleciona a sequência de perfis de compressão priorizando 30 fps em todo o vídeo
 * conforme a duração efetiva, mantendo o WebP animado abaixo de 490 KB.
 * @param {number} effectiveSeconds
 * @returns {Array<{ size: number, fps: number, qscale: number }>}
 */
function selectAnimatedStickerPasses(effectiveSeconds) {
  if (effectiveSeconds <= 6.5) {
    return [
      { size: 512, fps: 30, qscale: 45 },
      { size: 384, fps: 30, qscale: 35 },
      { size: 320, fps: 30, qscale: 25 },
      { size: 256, fps: 30, qscale: 20 },
      { size: 224, fps: 30, qscale: 15 },
      { size: 256, fps: 24, qscale: 18 }
    ];
  }

  if (effectiveSeconds <= 11.5) {
    return [
      { size: 512, fps: 30, qscale: 35 },
      { size: 320, fps: 30, qscale: 22 },
      { size: 256, fps: 30, qscale: 18 },
      { size: 224, fps: 30, qscale: 15 },
      { size: 192, fps: 30, qscale: 12 },
      { size: 192, fps: 24, qscale: 12 },
      { size: 192, fps: 18, qscale: 10 }
    ];
  }

  return [
    { size: 512, fps: 30, qscale: 30 },
    { size: 256, fps: 30, qscale: 15 },
    { size: 192, fps: 30, qscale: 10 },
    { size: 160, fps: 30, qscale: 8 },
    { size: 160, fps: 30, qscale: 3 },
    { size: 192, fps: 24, qscale: 8 },
    { size: 160, fps: 20, qscale: 8 }
  ];
}

/**
 * Converte vídeo para figurinha WebP animada (até `maxSeconds`),
 * com fundo desfocado e cantos arredondados, priorizando 30 fps
 * com compressão inter-quadros (`libwebp_anim`) e reduzindo resolução/qualidade
 * (e fps apenas em último caso) caso ultrapasse 490000 bytes.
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

  const masksBySize = new Map();
  let lastBuffer = null;

  try {
    for (const pass of passes) {
      let maskPath = masksBySize.get(pass.size);
      if (!maskPath) {
        maskPath = await createRoundedMaskFile(pass.size);
        masksBySize.set(pass.size, maskPath);
      }

      const blurRadius = Math.max(6, Math.round((pass.size * 18) / 512));
      const vf = buildBlurStickerFilter({ size: pass.size, fps: pass.fps, blurRadius });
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
        '-preset', 'default',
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
