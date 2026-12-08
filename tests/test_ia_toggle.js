import assert from 'assert';
import { handleMessages } from '../src/messageHandler.js';
import { AutoReply } from '../src/interaction/AutoReply.js';
import queueManager from '../src/queue/QueueManager.js';
import { getGroupConfig, updateGroupConfig } from '../src/database/sqlite.js';

console.log('🧪 Iniciando testes de /ia off, /ia on e silenciamento do AutoReply...');

const GROUP_JID = '120363888777666555@g.us';
const BOT_PN = '5571900000000@s.whatsapp.net';
const BOT_LID = '111222333444555@lid';
const OWNER_LID = '270849747734673@lid';
const OWNER_PN = '5571981756869@s.whatsapp.net';
const ADMIN_LID = '333444555666777@lid';
const ADMIN_PN = '5571922223333@s.whatsapp.net';
const MEMBER_LID = '777888999000111@lid';
const MEMBER_PN = '5571944445555@s.whatsapp.net';

const sent = [];
let presenceCalls = 0;

const mockRawSock = {
  user: { id: '5571900000000:1@s.whatsapp.net', lid: BOT_LID },
  groupMetadata: async () => ({
    id: GROUP_JID,
    subject: 'Grupo Teste IA',
    addressingMode: 'lid',
    participants: [
      { id: BOT_LID, lid: BOT_LID, jid: BOT_PN, admin: 'admin' },
      { id: OWNER_LID, lid: OWNER_LID, jid: OWNER_PN, admin: null },
      { id: ADMIN_LID, lid: ADMIN_LID, jid: ADMIN_PN, admin: 'admin' },
      { id: MEMBER_LID, lid: MEMBER_LID, jid: MEMBER_PN, admin: null }
    ]
  }),
  sendPresenceUpdate: async () => {
    presenceCalls++;
  },
  sendMessage: async (jid, content) => {
    sent.push({ jid, content });
    return { key: { remoteJid: jid, id: `IA_OUT_${sent.length}` } };
  }
};

const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
queueManager.minDelay = 0;
queueManager.maxDelay = 0;

try {
  // 1. Estado padrão de grupo novo deve ser ativado (ai_chat === 1)
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });
  assert.strictEqual(getGroupConfig(GROUP_JID).ai_chat, 1, 'Grupo deve começar com ai_chat = 1');

  // 2. /ia off no PV deve responder que só funciona em grupos
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: OWNER_PN, fromMe: false, id: 'IA_PV_OFF' },
    message: { conversation: '/ia off' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/grupos/i.test(sent[0].content.text), `Esperava aviso de grupo apenas, recebeu: ${sent[0].content.text}`);

  // 3. Membro comum NÃO pode dar /ia off no grupo
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IA_MEM_OFF' },
    message: { conversation: '/ia off' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/administradores|dono/i.test(sent[0].content.text), 'Membro comum deve ser bloqueado em /ia off');
  assert.strictEqual(getGroupConfig(GROUP_JID).ai_chat, 1);

  // 4. Dono (mesmo via @lid sem admin no grupo) consegue dar /ia off
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'IA_OWNER_OFF' },
    message: { conversation: '/ia off' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/desativado/i.test(sent[0].content.text), `Esperava confirmação de desativado, recebeu: ${sent[0].content.text}`);
  assert.strictEqual(getGroupConfig(GROUP_JID).ai_chat, 0);

  // 5. Com /ia off, menção @seiha, menção ao JID e resposta direta ao bot NÃO geram resposta no AutoReply
  sent.length = 0;
  presenceCalls = 0;

  const r1 = await AutoReply.processMessage(
    mockRawSock,
    {
      key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'AR_1' },
      pushName: 'Membro',
      message: { conversation: 'ei @seiha responde aqui' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    },
    'ei @seiha responde aqui'
  );
  assert.strictEqual(r1, false, 'AutoReply não pode responder @seiha quando /ia off');

  const r2 = await AutoReply.processMessage(
    mockRawSock,
    {
      key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'AR_2' },
      pushName: 'Membro',
      message: {
        extendedTextMessage: {
          text: 'oi bot',
          contextInfo: { mentionedJid: [BOT_LID], participant: BOT_LID }
        }
      },
      messageTimestamp: Math.floor(Date.now() / 1000)
    },
    'oi bot'
  );
  assert.strictEqual(r2, false, 'AutoReply não pode responder menção/citação direta ao bot quando /ia off');
  assert.strictEqual(sent.length, 0, 'Nenhuma mensagem pode ser enviada pelo AutoReply com /ia off');
  assert.strictEqual(presenceCalls, 0, 'Não deve enviar status digitando com /ia off');

  // 6. Com /ia off, /ia <pergunta> no grupo avisa que está desativado
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IA_ASK_OFF' },
    message: { conversation: '/ia qual a capital do Brasil?' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/desativada/i.test(sent[0].content.text) && sent[0].content.text.includes('/ia on'), `Esperava aviso de IA desativada, recebeu: ${sent[0].content.text}`);

  // 7. /ia status mostra Desativado
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IA_STATUS_OFF' },
    message: { conversation: '/ia status' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/desativado/i.test(sent[0].content.text), `Esperava status Desativado, recebeu: ${sent[0].content.text}`);

  // 8. Outros comandos (ex: /ping) continuam funcionando com /ia off
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'PING_WITH_IA_OFF' },
    message: { conversation: '/ping' }
  });
  assert.strictEqual(sent.length, 1, 'Outros comandos devem continuar funcionando normalmente com /ia off');

  // 9. Admin do grupo consegue reativar com /ia on
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: ADMIN_LID, id: 'IA_ADMIN_ON' },
    message: { conversation: '/ia on' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/ativado/i.test(sent[0].content.text), `Esperava confirmação de ativado, recebeu: ${sent[0].content.text}`);
  assert.strictEqual(getGroupConfig(GROUP_JID).ai_chat, 1);

  console.log('✅ Todos os testes de /ia off, /ia on e AutoReply passaram com sucesso!');
} finally {
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
}
