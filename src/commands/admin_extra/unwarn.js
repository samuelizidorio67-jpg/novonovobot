import { removeWarn, resetWarns } from '../../database/sqlite.js';
import { extractContextInfo } from '../../utils/viewOnceManager.js';
import { grupoApenas, adminOuDonoApenas, marcaAlguem, aviso, sucesso, linha } from '../../config/messages.js';
import { MAX_WARNS, collectWarnTarget, getEffectiveWarns, isSenderAdminOrOwner } from './warn.js';

const RESET_KEYWORDS = new Set(['all', 'tudo', 'todas', 'todos', 'zerar', 'reset']);

export async function handleUnwarnCommand(sock, msg, args, sender, mentioned, { resetAllByDefault = false } = {}) {
  const from = msg.key.remoteJid;
  if (!from.endsWith('@g.us')) {
    return sock.sendMessage(from, { text: grupoApenas() }, { quoted: msg });
  }

  const groupMetadata = await sock.groupMetadata(from);
  const participants = groupMetadata.participants;

  if (!(await isSenderAdminOrOwner(sock, from, participants, sender, msg))) {
    return sock.sendMessage(from, { text: adminOuDonoApenas() }, { quoted: msg });
  }

  const contextInfo = extractContextInfo(msg);
  const target = mentioned[0] || contextInfo?.participant;
  if (!target) {
    return sock.sendMessage(from, { text: marcaAlguem() }, { quoted: msg });
  }

  const { primary, aliases } = collectWarnTarget(groupMetadata, target);
  const { total: currentTotal, activeKeys } = getEffectiveWarns(from, aliases);

  if (currentTotal <= 0) {
    return sock.sendMessage(from, {
      text: aviso(`@${primary.split('@')[0]} não possui advertências neste grupo.`),
      mentions: [primary]
    }, { quoted: msg });
  }

  const cleanArgs = (args || []).map((a) => String(a || '').trim().toLowerCase()).filter((a) => a && !a.startsWith('@'));
  const shouldResetAll = resetAllByDefault || cleanArgs.some((a) => RESET_KEYWORDS.has(a));

  if (shouldResetAll) {
    for (const key of aliases) {
      await resetWarns(from, key);
    }
    return sock.sendMessage(from, {
      text: `${sucesso(`Todas as advertências de @${primary.split('@')[0]} foram zeradas.`)}\n\n${linha('Total', `0/${MAX_WARNS}`)}`,
      mentions: [primary]
    }, { quoted: msg });
  }

  const numericArg = cleanArgs.find((a) => /^\d+$/.test(a));
  const requestedAmount = numericArg ? Math.max(1, parseInt(numericArg, 10)) : 1;
  let remainingToRemove = Math.min(requestedAmount, currentTotal);

  for (const item of activeKeys) {
    if (remainingToRemove <= 0) break;
    const take = Math.min(item.count, remainingToRemove);
    await removeWarn(from, item.key, take);
    remainingToRemove -= take;
  }

  const { total: remaining } = getEffectiveWarns(from, aliases);
  const removed = currentTotal - remaining;
  const label = removed === 1 ? '1 advertência removida' : `${removed} advertências removidas`;

  return sock.sendMessage(from, {
    text: `${sucesso(`${label} de @${primary.split('@')[0]}.`)}\n\n${linha('Total', `${remaining}/${MAX_WARNS}`)}`,
    mentions: [primary]
  }, { quoted: msg });
}
