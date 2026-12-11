import assert from 'assert';
import axios from 'axios';
import sharp from 'sharp';
import { handleMessages } from '../src/messageHandler.js';
import { AutoReply } from '../src/interaction/AutoReply.js';
import { PersonalityManager } from '../src/interaction/PersonalityManager.js';
import { conversationMemory } from '../src/interaction/ConversationMemory.js';
import queueManager from '../src/queue/QueueManager.js';
import { updateGroupConfig } from '../src/database/sqlite.js';

console.log('🧪 Iniciando testes de conversa automática no PV...');

const PV_USER_PN = '5571988887777@s.whatsapp.net';
const PV_USER_LID = '199988877766655@lid';
const PV_FALLBACK_PN = '551188880009@s.whatsapp.net';
const PV_FALLBACK_LID = '188877766655544@lid';
const GROUP_JID = '120363999777888999@g.us';
const BOT_LID = '100000000000001@lid';

const origPost = axios.post;
const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
const origApiKey = process.env.AI_API_KEY;
const origApiKeys = process.env.AI_API_KEYS;
const origGroqKey = process.env.GROQ_API_KEY;
const origGroqKeys = process.env.GROQ_API_KEYS;

queueManager.minDelay = 0;
queueManager.maxDelay = 0;
process.env.AI_API_KEY = 'gsk_test_pv_mock_key_000000';
process.env.AI_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.GROQ_API_KEYS = '';

function createBaileysBadRequestError() {
  const err = new Error('bad-request');
  err.data = 400;
  err.isBoom = true;
  return err;
}

const samplePngBuffer = await sharp({
  create: { width: 32, height: 32, channels: 3, background: { r: 30, g: 140, b: 220 } }
}).png().toBuffer();

try {
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });

  // 1. Prompt de sistema no PV indica conversa privada 1 a 1 e continua enxuto (< 1600 chars)
  {
    const pvPrompt = PersonalityManager.getSystemInstruction({
      isGroup: false,
      groupName: 'Conversa Privada (PV)',
      userName: 'Marina',
      userFacts: ['Gosta de café']
    });
    assert.ok(pvPrompt.length < 1600, `System prompt no PV deve ficar compacto (atual: ${pvPrompt.length})`);
    assert.ok(/Privado \(PV, 1 a 1\)/i.test(pvPrompt), 'System prompt no PV deve sinalizar conversa privada 1 a 1');
    assert.ok(!pvPrompt.includes('Grupo: Conversa Privada'), 'No PV não deve rotular a conversa como Grupo');
    assert.ok(pvPrompt.includes('Marina') && pvPrompt.includes('Gosta de café'));
  }

  // 2. Conversa normal multi-turn no PV (sem @seiha, sem citação) via handleMessages
  {
    conversationMemory.clearHistory(PV_USER_PN);
    queueManager.clearRoutingCache();
    const capturedPayloads = [];
    let callNum = 0;
    axios.post = async (url, body) => {
      callNum++;
      capturedPayloads.push(body);
      return {
        data: {
          choices: [{
            finish_reason: 'stop',
            message: { content: callNum === 1 ? 'fala marina, qual a boa de hoje?' : 'oxe sério mermão? conta tudo' }
          }]
        }
      };
    };

    const sent = [];
    const presences = [];
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async (state, jid) => { presences.push({ state, jid }); },
      sendMessage: async (jid, content, opts) => {
        sent.push({ jid, content, opts });
        return { key: { remoteJid: jid, fromMe: true, id: `PV_BOT_${sent.length}` } };
      }
    };

    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_IN_1' },
      pushName: 'Marina',
      message: { conversation: 'oi seiha, tudo bem?' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.strictEqual(sent.length, 1, 'Bot deve responder mensagem comum no PV sem precisar de @seiha');
    assert.strictEqual(sent[0].jid, PV_USER_PN);
    assert.strictEqual(sent[0].content.text, 'fala marina, qual a boa de hoje?');
    assert.strictEqual(presences[0]?.state, 'composing');
    assert.ok(capturedPayloads[0].messages[0].content.includes('Privado (PV, 1 a 1)'));

    // Segunda mensagem no PV mantém o histórico multi-turn sem duplicação
    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_IN_2' },
      pushName: 'Marina',
      message: { conversation: 'arranjei uma fofoca pesada hoje' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.strictEqual(sent.length, 2, 'Bot deve continuar conversando no PV na segunda mensagem');
    const secondMessages = capturedPayloads[1].messages;
    assert.strictEqual(secondMessages[1].role, 'user');
    assert.strictEqual(secondMessages[1].content, 'oi seiha, tudo bem?');
    assert.strictEqual(secondMessages[2].role, 'assistant');
    assert.strictEqual(secondMessages[2].content, 'fala marina, qual a boa de hoje?');
    assert.strictEqual(secondMessages[3].role, 'user');
    assert.strictEqual(secondMessages[3].content, 'arranjei uma fofoca pesada hoje');
  }

  // 3. PV chegando como @lid + senderPn usa fallback bad-request (PN -> LID) e unifica memória no chat resolvido
  {
    conversationMemory.clearHistory(PV_FALLBACK_PN);
    conversationMemory.clearHistory(PV_FALLBACK_LID);
    queueManager.clearRoutingCache();

    axios.post = async () => ({
      data: {
        choices: [{ finish_reason: 'stop', message: { content: 'cheguei no teu pv mermão kkk' } }]
      }
    });

    const attempts = [];
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      sendMessage: async (jid, content) => {
        attempts.push({ jid, text: content?.text });
        if (jid === PV_FALLBACK_PN) {
          throw createBaileysBadRequestError();
        }
        return { key: { remoteJid: jid, fromMe: true, id: 'PV_LID_FALLBACK_OUT' } };
      }
    };

    await handleMessages(mockRawSock, {
      key: {
        remoteJid: PV_FALLBACK_LID,
        senderPn: PV_FALLBACK_PN,
        fromMe: false,
        id: 'PV_LID_IN_1'
      },
      pushName: 'Rafa',
      message: { conversation: 'salve bot, responde no pv?' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.deepStrictEqual(
      attempts.map((a) => a.jid),
      [PV_FALLBACK_PN, PV_FALLBACK_LID],
      'AutoReply no PV deve aproveitar o fallback PN -> LID do QueueManager quando PN dá bad-request'
    );
    assert.strictEqual(
      conversationMemory.getRawHistory(PV_FALLBACK_PN).length,
      2,
      'Histórico de conversa no PV deve ficar unificado no JID resolvido'
    );
  }

  // 4. Foto comum sem legenda no PV aciona visão; foto view-once sem legenda no PV NÃO aciona AutoReply
  {
    conversationMemory.clearHistory(PV_USER_PN);
    let capturedImgPayload = null;
    let apiCalls = 0;
    axios.post = async (url, body) => {
      apiCalls++;
      capturedImgPayload = body;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'que azulão é esse ai kkkk' } }]
        }
      };
    };

    const sent = [];
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: `PV_IMG_OUT_${sent.length}` } };
      }
    };

    // View-once no PV não pode disparar AutoReply nem chamar IA
    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_VO_IN' },
      pushName: 'Marina',
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: { viewOnce: true, jpegThumbnail: samplePngBuffer }
          }
        }
      },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(apiCalls, 0, 'Foto view-once no PV não deve acionar AutoReply');
    assert.strictEqual(sent.length, 0);

    // Foto comum sem legenda no PV dispara visão normalmente
    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_PHOTO_IN' },
      pushName: 'Marina',
      message: {
        imageMessage: { jpegThumbnail: samplePngBuffer }
      },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(apiCalls, 1, 'Foto comum sem legenda no PV deve acionar visão');
    assert.strictEqual(sent.length, 1);
    const lastUser = capturedImgPayload.messages.filter((m) => m.role === 'user').pop();
    assert.ok(Array.isArray(lastUser.content) && lastUser.content[1]?.type === 'image_url');
  }

  // 5. Citação no PV (própria mensagem do usuário) inclui contexto sem dizer "à sua mensagem"
  {
    conversationMemory.clearHistory(PV_USER_PN);
    let capturedPrompt = '';
    axios.post = async (url, body) => {
      capturedPrompt = body.messages.filter((m) => m.role === 'user').pop()?.content || '';
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'entendi agora kkkk' } }]
        }
      };
    };

    const sent = [];
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: 'PV_QUOTE_SELF_OUT' } };
      }
    };

    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_QUOTE_SELF_IN' },
      pushName: 'Marina',
      message: {
        extendedTextMessage: {
          text: 'era disso aqui que eu tava falando',
          contextInfo: {
            stanzaId: 'USER_OLD_MSG_1',
            participant: PV_USER_PN,
            quotedMessage: { conversation: 'vou viajar pra Salvador sexta' }
          }
        }
      },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.strictEqual(sent.length, 1);
    assert.ok(
      capturedPrompt.includes('citando a mensagem "vou viajar pra Salvador sexta"'),
      `Esperava contexto de citação neutra no PV, veio: ${capturedPrompt}`
    );
  }

  // 6. Proteções críticas no PV: fromMe, canal (@newsletter), broadcast (@broadcast) e msg antiga (> 10 min)
  {
    let apiCalls = 0;
    axios.post = async () => {
      apiCalls++;
      return { data: { choices: [{ finish_reason: 'stop', message: { content: 'não deveria responder' } }] } };
    };

    const sent = [];
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: 'UNEXPECTED' } };
      }
    };

    // 6A. fromMe = true no PV (via handleMessages E direto no AutoReply)
    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: true, id: 'PV_FROM_ME_1' },
      message: { conversation: 'oi amigo tudo bem' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    const directFromMe = await AutoReply.processMessage(
      mockRawSock,
      {
        key: { remoteJid: PV_USER_PN, fromMe: true, id: 'PV_FROM_ME_2' },
        message: { conversation: 'eco do proprio bot' },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      'eco do proprio bot'
    );
    assert.strictEqual(directFromMe, false, 'AutoReply nunca deve responder mensagem fromMe');

    // 6B. Canal (@newsletter) e lista de transmissão (@broadcast)
    await handleMessages(mockRawSock, {
      key: { remoteJid: '120363000000111222@newsletter', fromMe: false, id: 'NEWS_1' },
      message: { conversation: 'novidade do canal' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    const directBroadcast = await AutoReply.processMessage(
      mockRawSock,
      {
        key: { remoteJid: '123456789@broadcast', fromMe: false, id: 'BCAST_1' },
        message: { conversation: 'mensagem de lista de transmissão' },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      'mensagem de lista de transmissão'
    );
    assert.strictEqual(directBroadcast, false, 'Broadcast não deve acionar AutoReply');

    // 6C. Mensagem antiga de histórico/sync (1 hora atrás) no PV
    const oneHourAgoSec = Math.floor(Date.now() / 1000) - 3600;
    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_LID, fromMe: false, id: 'PV_STALE_1' },
      pushName: 'Antigo',
      message: { conversation: 'mensagem velha de sync' },
      messageTimestamp: oneHourAgoSec
    });

    // 6D. Mensagem aleatória em grupo sem menção/citação continua NÃO respondendo
    await handleMessages(mockRawSock, {
      key: { remoteJid: GROUP_JID, participant: PV_USER_PN, fromMe: false, id: 'GRP_RANDOM_1' },
      pushName: 'Marina',
      message: { conversation: 'bom dia grupo tudo bem' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    assert.strictEqual(apiCalls, 0, 'Nenhum caso bloqueado deve chamar a API de IA');
    assert.strictEqual(sent.length, 0, 'Nenhum caso bloqueado deve enviar mensagem');
  }

  // 7. Frases naturais no PV começando com "ajuda", "perfil" ou "ping" viram conversa; "ping" isolado continua comando
  {
    conversationMemory.clearHistory(PV_USER_PN);
    let aiReplies = 0;
    axios.post = async () => {
      aiReplies++;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'fala logo o que pegou kkk' } }]
        }
      };
    };

    const sent = [];
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      sendMessage: async (jid, content) => {
        sent.push({ jid, content });
        return { key: { remoteJid: jid, fromMe: true, id: `PV_SHORTCUT_${sent.length}` } };
      }
    };

    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_AJUDA_FRASE' },
      pushName: 'Marina',
      message: { conversation: 'ajuda eu aqui mano to perdido' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(aiReplies, 1, 'Frase "ajuda eu aqui..." no PV deve ir para a conversa com IA');
    assert.strictEqual(sent[0].content.text, 'fala logo o que pegou kkk');

    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_PING_FRASE' },
      pushName: 'Marina',
      message: { conversation: 'ping ta muito alto no jogo hoje' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(aiReplies, 2, 'Frase "ping ta muito alto..." no PV deve ir para a conversa com IA');

    // "ping" isolado no PV ainda executa o comando /ping sem chamar IA
    await handleMessages(mockRawSock, {
      key: { remoteJid: PV_USER_PN, fromMe: false, id: 'PV_PING_CMD' },
      pushName: 'Marina',
      message: { conversation: 'ping' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(aiReplies, 2, '"ping" isolado no PV deve acionar /ping e não a IA');
    assert.strictEqual(sent.length, 3);
    assert.ok(/pong|ms|lat[êe]ncia/i.test(sent[2].content.text), `Esperava resposta do /ping, recebeu: ${sent[2].content.text}`);
  }

  console.log('✅ Todos os testes de conversa automática no PV passaram com sucesso!');
} finally {
  axios.post = origPost;
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
  process.env.AI_API_KEY = origApiKey;
  process.env.AI_API_KEYS = origApiKeys;
  process.env.GROQ_API_KEY = origGroqKey;
  process.env.GROQ_API_KEYS = origGroqKeys;
  queueManager.clearRoutingCache();
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });
}
