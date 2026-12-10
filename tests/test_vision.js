import assert from 'assert';
import axios from 'axios';
import sharp from 'sharp';
import { handleMessages } from '../src/messageHandler.js';
import { AutoReply } from '../src/interaction/AutoReply.js';
import { conversationMemory } from '../src/interaction/ConversationMemory.js';
import { extractImageTarget, hasDirectImage, downloadImageAsDataUrl, buildMultimodalContent } from '../src/utils/visionHelper.js';
import queueManager from '../src/queue/QueueManager.js';
import { updateGroupConfig } from '../src/database/sqlite.js';

console.log('🧪 Iniciando testes de visão de imagens (AutoReply + /ia + qwen/qwen3.8-27b)...');

const GROUP_JID = '120363999555444333@g.us';
const BOT_PN = '5571981756869@s.whatsapp.net';
const BOT_LID = '270849747734673@lid';
const MEMBER_LID = '999888777666555@lid';

const origPost = axios.post;
const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
const origApiKey = process.env.AI_API_KEY;

queueManager.minDelay = 0;
queueManager.maxDelay = 0;
process.env.AI_API_KEY = '';

// Gera um PNG válido 32x32 vermelho com sharp para simular foto do WhatsApp
const samplePngBuffer = await sharp({
  create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 30, b: 30 } }
}).png().toBuffer();

const fakeDownloadFn = async () => (async function* () {
  yield samplePngBuffer;
})();

try {
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });

  // 1. Extração e compressão básica (ignora view-once!)
  {
    const directImgMsg = {
      message: {
        imageMessage: {
          caption: 'olha meu carro',
          mediaKey: Buffer.from('1234567890abcdef'),
          directPath: '/v/t62/test.enc'
        }
      }
    };
    assert.strictEqual(hasDirectImage(directImgMsg), true);
    const target = extractImageTarget(directImgMsg);
    assert.strictEqual(target.source, 'direct');
    assert.strictEqual(target.caption, 'olha meu carro');

    const dataUrl = await downloadImageAsDataUrl(target.imageMessage, { downloadFn: fakeDownloadFn });
    assert.ok(dataUrl && dataUrl.startsWith('data:image/jpeg;base64,'), 'Deve comprimir e converter para data:image/jpeg;base64,...');

    // View-once NUNCA deve ser extraída para visão automática
    const viewOnceImgMsg = {
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: {
              viewOnce: true,
              mediaKey: Buffer.from('1234567890abcdef'),
              directPath: '/v/t62/vo.enc'
            }
          }
        }
      }
    };
    assert.strictEqual(hasDirectImage(viewOnceImgMsg), false, 'Não pode extrair imagem view-once');
    assert.strictEqual(extractImageTarget(viewOnceImgMsg), null, 'extractImageTarget deve ignorar view-once');

    const mm = buildMultimodalContent('o que é isso?', dataUrl);
    assert.ok(Array.isArray(mm) && mm.length === 2);
    assert.strictEqual(mm[0].type, 'text');
    assert.strictEqual(mm[1].type, 'image_url');
    assert.strictEqual(mm[1].image_url.url, dataUrl);
  }

  // 2. Foto SEM legenda respondendo uma mensagem do bot -> deve acionar AutoReply e mandar image_url pro qwen3.8-27b
  {
    let capturedPayload = null;
    axios.post = async (url, body) => {
      capturedPayload = body;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'que foto vermelha doida é essa kkkkk' } }]
        }
      };
    };

    conversationMemory.clearHistory(GROUP_JID);
    const sent = [];
    const mockSock = {
      user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid, content, opts) => {
        sent.push({ jid, content, opts });
        return { key: { remoteJid: jid, fromMe: true, id: `VIS_OUT_${sent.length}` } };
      }
    };

    const replied = await AutoReply.processMessage(
      mockSock,
      {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'VIS_IN_1' },
        pushName: 'Pedro',
        message: {
          imageMessage: {
            jpegThumbnail: samplePngBuffer,
            contextInfo: {
              stanzaId: 'BOT_MSG_OLD',
              participant: BOT_LID
            }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      ''
    );

    assert.strictEqual(replied, true, 'Foto sem legenda respondendo mensagem do bot deve gerar resposta');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].content.text, 'que foto vermelha doida é essa kkkkk');
    assert.strictEqual(capturedPayload.model, 'qwen/qwen3.8-27b');

    const lastUser = capturedPayload.messages.filter((m) => m.role === 'user').pop();
    assert.ok(Array.isArray(lastUser.content), 'Última mensagem enviada à Groq deve ser array multimodal');
    assert.strictEqual(lastUser.content[0].type, 'text');
    assert.strictEqual(lastUser.content[1].type, 'image_url');
    assert.ok(lastUser.content[1].image_url.url.startsWith('data:image/jpeg;base64,'));

    // Memória NÃO deve guardar base64 (apenas texto leve)
    const rawMem = conversationMemory.getRawHistory(GROUP_JID);
    assert.ok(rawMem.every((m) => !String(m.text).includes('base64')), 'ConversationMemory nunca deve armazenar base64');
  }

  // 3. Foto aleatória no grupo SEM mencionar/responder o bot -> NÃO chama a Groq nem responde
  {
    let apiCalled = false;
    axios.post = async () => {
      apiCalled = true;
      return { data: { choices: [{ message: { content: 'não deveria rodar' } }] } };
    };

    const sent = [];
    const mockSock = {
      user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: 'UNEXPECTED' } };
      }
    };

    const replied = await AutoReply.processMessage(
      mockSock,
      {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'VIS_RANDOM' },
        pushName: 'Pedro',
        message: {
          imageMessage: {
            caption: 'bom dia galera',
            jpegThumbnail: samplePngBuffer
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      'bom dia galera'
    );

    assert.strictEqual(replied, false, 'Foto aleatória sem menção/citação ao bot não deve acionar resposta');
    assert.strictEqual(apiCalled, false, 'Não deve chamar a API da Groq em foto aleatória');
    assert.strictEqual(sent.length, 0);
  }

  // 4. Responder uma foto de outro membro mencionando @seiha -> extrai a imagem citada e envia para qwen3.8-27b
  {
    let capturedPayload = null;
    axios.post = async (url, body) => {
      capturedPayload = body;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'kkkkkkkk olha a cara disso' } }]
        }
      };
    };

    const sent = [];
    const mockRawSock = {
      user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: `VIS_Q_${sent.length}` } };
      }
    };

    await handleMessages(mockRawSock, {
      key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'VIS_QUOTE_IMG' },
      pushName: 'Lucas',
      message: {
        extendedTextMessage: {
          text: '@seiha olha essa foto kkk',
          contextInfo: {
            stanzaId: 'OTHER_MEMBER_PHOTO',
            participant: '111000111000111@lid',
            quotedMessage: {
              imageMessage: {
                caption: 'meu almoço',
                jpegThumbnail: samplePngBuffer
              }
            }
          }
        }
      },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.strictEqual(sent.length, 1, 'Menção @seiha respondendo foto de outro membro deve responder');
    assert.strictEqual(capturedPayload.model, 'qwen/qwen3.8-27b');
    const lastUser = capturedPayload.messages.filter((m) => m.role === 'user').pop();
    assert.ok(Array.isArray(lastUser.content) && lastUser.content[1]?.type === 'image_url', 'Deve anexar a imagem citada no payload multimodal');
  }

  // 5. Comando /ia respondendo uma imagem (mesmo sem texto depois de /ia!)
  {
    let capturedPayload = null;
    axios.post = async (url, body) => {
      capturedPayload = body;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'A imagem mostra um quadrado vermelho.' } }]
        }
      };
    };

    const sent = [];
    const mockRawSock = {
      user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: `IA_VIS_${sent.length}` } };
      }
    };

    await handleMessages(mockRawSock, {
      key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IA_IMG_CMD' },
      pushName: 'Ana',
      message: {
        extendedTextMessage: {
          text: '/ia que cor é essa?',
          contextInfo: {
            stanzaId: 'IMG_TO_ANALYZE',
            participant: MEMBER_LID,
            quotedMessage: {
              imageMessage: {
                jpegThumbnail: samplePngBuffer
              }
            }
          }
        }
      },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.strictEqual(sent.length, 2, 'Deve enviar status de análise e a resposta final');
    assert.ok(/analisando a imagem/i.test(sent[0].content.text));
    assert.ok(sent[1].content.text.includes('quadrado vermelho'));
    assert.ok(!sent[1].content.text.includes('Não encontrei fontes na web'), 'Análise de imagem não deve exibir aviso de falta de fontes web');
    assert.strictEqual(capturedPayload.model, 'qwen/qwen3.8-27b');
    const userTurn = capturedPayload.messages.find((m) => m.role === 'user');
    assert.ok(Array.isArray(userTurn.content) && userTurn.content[1]?.type === 'image_url', '/ia deve enviar image_url para a Groq');
  }

  console.log('✅ Todos os testes de visão de imagens passaram com sucesso!');
} finally {
  axios.post = origPost;
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
  process.env.AI_API_KEY = origApiKey;
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });
}
