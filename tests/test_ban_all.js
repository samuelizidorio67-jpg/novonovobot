import assert from 'assert';
import { handleMessages } from '../src/messageHandler.js';
import { setBanAllBatchDelayMs, clearPendingBanAll } from '../src/commands/admin.js';
import queueManager from '../src/queue/QueueManager.js';

console.log('🧪 Iniciando testes de /ban all e proteções de segurança...');

const GROUP_JID = '120363777666555444@g.us';
const BOT_LID = '111000111000111@lid';
const BOT_PN = '5571900000001@s.whatsapp.net';
const OWNER_LID = '270849747734673@lid';
const OWNER_PN = '5571981756869@s.whatsapp.net';
const CREATOR_LID = '222000222000222@lid';
const CREATOR_PN = '5571911110000@s.whatsapp.net';
const OTHER_ADMIN_LID = '333000333000333@lid';
const OTHER_ADMIN_PN = '5571922220000@s.whatsapp.net';

const extraMembers = Array.from({ length: 6 }, (_, i) => ({
  id: `90000000000000${i + 1}@lid`,
  lid: `90000000000000${i + 1}@lid`,
  jid: `557198000000${i + 1}@s.whatsapp.net`,
  admin: null
}));

const sent = [];
const updates = [];
let failSpecificJid = null;

const mockRawSock = {
  user: { id: '5571900000001:2@s.whatsapp.net', lid: BOT_LID },
  groupMetadata: async () => ({
    id: GROUP_JID,
    addressingMode: 'lid',
    participants: [
      { id: BOT_LID, lid: BOT_LID, jid: BOT_PN, admin: 'admin' },
      { id: OWNER_LID, lid: OWNER_LID, jid: OWNER_PN, admin: null },
      { id: CREATOR_LID, lid: CREATOR_LID, jid: CREATOR_PN, admin: 'superadmin' },
      { id: OTHER_ADMIN_LID, lid: OTHER_ADMIN_LID, jid: OTHER_ADMIN_PN, admin: 'admin' },
      ...extraMembers
    ]
  }),
  groupParticipantsUpdate: async (jid, targets, action) => {
    if (action === 'remove' && failSpecificJid && targets.includes(failSpecificJid)) {
      throw new Error('forced-remove-error');
    }
    updates.push({ jid, targets: [...targets], action });
  },
  sendMessage: async (jid, content) => {
    sent.push({ jid, content });
    return { key: { remoteJid: jid, id: `BAN_OUT_${sent.length}` } };
  }
};

const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
queueManager.minDelay = 0;
queueManager.maxDelay = 0;
setBanAllBatchDelayMs(0);

try {
  clearPendingBanAll();

  // 1. Admin comum (que NÃO é o dono do bot) é bloqueado em /ban all
  sent.length = 0;
  updates.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OTHER_ADMIN_LID, id: 'BA_ADMIN_DENIED' },
    message: { conversation: '/ban all' }
  });
  assert.strictEqual(sent.length, 1);
  assert(/dono/i.test(sent[0].content.text), `Esperava bloqueio somente dono, recebeu: ${sent[0].content.text}`);
  assert.strictEqual(updates.length, 0);

  // 2. /ban all no PV é bloqueado
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: OWNER_PN, fromMe: false, id: 'BA_PV' },
    message: { conversation: '/ban all' }
  });
  assert(/grupos/i.test(sent[0].content.text));

  // 3. Dono digita /ban all -> pede confirmação sem remover ninguém (6 membros + 1 outro admin = 7 alvos)
  sent.length = 0;
  updates.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'BA_STEP1' },
    message: { conversation: '/ban all' }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('*7*') && sent[0].content.text.includes('/ban all confirmar'), `Esperava pedido de confirmação para 7 alvos, recebeu: ${sent[0].content.text}`);
  assert.strictEqual(updates.length, 0, 'Não pode remover antes da confirmação');

  // 4. /ban all cancelar limpa a confirmação
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'BA_CANCEL' },
    message: { conversation: '/ban all cancelar' }
  });
  assert(/cancelada/i.test(sent[0].content.text));

  // 5. /ban all confirmar sem confirmação ativa NÃO executa
  sent.length = 0;
  updates.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'BA_NO_PENDING' },
    message: { conversation: '/ban all confirmar' }
  });
  assert.strictEqual(updates.length, 0, 'Não pode executar sem confirmação ativa');

  // 6. Agora confirma de verdade (a tentativa anterior abriu janela de 30s)
  sent.length = 0;
  updates.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'BA_EXEC' },
    message: { conversation: '/ban all confirmar' }
  });

  // Deve ter feito demote no OTHER_ADMIN_LID e remove em 2 lotes (5 + 2 = 7), sem tocar em BOT, OWNER ou CREATOR
  const demoted = updates.filter((u) => u.action === 'demote').flatMap((u) => u.targets);
  const removedBatches = updates.filter((u) => u.action === 'remove');
  const removedAll = removedBatches.flatMap((u) => u.targets);

  assert.deepStrictEqual(demoted, [OTHER_ADMIN_LID], 'Outro admin deve ser rebaixado antes da remoção');
  assert.strictEqual(removedBatches.length, 2, '7 alvos em lotes de 5 devem gerar 2 chamadas remove');
  assert.strictEqual(removedAll.length, 7);
  assert(!removedAll.includes(BOT_LID), 'Bot nunca pode ser banido');
  assert(!removedAll.includes(OWNER_LID), 'Dono nunca pode ser banido');
  assert(!removedAll.includes(CREATOR_LID), 'Criador (superadmin) nunca pode ser banido');
  assert(sent.some((s) => s.content.text.includes('*7* participante(s) removido(s)')));

  // 7. Fallback individual quando 1 participante do lote falha
  failSpecificJid = extraMembers[1].lid;
  sent.length = 0;
  updates.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'BA_F1' },
    message: { conversation: '/ban all' }
  });
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'BA_F2' },
    message: { conversation: '/ban all confirmar' }
  });
  const removedFallback = updates.filter((u) => u.action === 'remove').flatMap((u) => u.targets);
  assert.strictEqual(removedFallback.length, 6, 'Os outros 6 participantes devem ser removidos via fallback individual');
  assert(!removedFallback.includes(failSpecificJid));
  assert(sent.some((s) => s.content.text.includes('*6* participante(s) removido(s)') && s.content.text.includes('*1* participante(s)')));

  // 8. /ban individual protege o dono mesmo mencionado por @lid
  failSpecificJid = null;
  sent.length = 0;
  updates.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OTHER_ADMIN_LID, id: 'BAN_OWNER_LID' },
    message: {
      extendedTextMessage: {
        text: '/ban @owner',
        contextInfo: { mentionedJid: [OWNER_LID] }
      }
    }
  });
  assert.strictEqual(updates.length, 0);
  assert(/dono/i.test(sent[0].content.text));

  console.log('✅ Todos os testes de /ban all e proteções de segurança passaram com sucesso!');
} finally {
  failSpecificJid = null;
  clearPendingBanAll();
  setBanAllBatchDelayMs(1200);
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
}
