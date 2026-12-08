import { checkIfOwner, isAdmin, isBotAdmin, isPhoneJid, resolveActionTarget, resolveSenderCandidates } from '../admin.js';
import { addWarn, getWarns, resetWarns } from '../../database/sqlite.js';
import { extractContextInfo } from '../../utils/viewOnceManager.js';
import { grupoApenas, adminOuDonoApenas, marcaAlguem, aviso, sucesso, linha } from '../../config/messages.js';

export const MAX_WARNS = 3;

export function collectWarnTarget(groupMetadata, target) {
  const resolved = groupMetadata ? resolveActionTarget(groupMetadata, target) : null;
  const primary = resolved?.actionJid || target;
  const rawAliases = [
    primary,
    target,
    resolved?.participant?.id,
    resolved?.participant?.jid,
    resolved?.participant?.lid
  ].filter(Boolean);
  const aliases = [...new Set(rawAliases)];
  return { primary, aliases, resolved };
}

export function getEffectiveWarns(groupJid, aliases) {
  let total = 0;
  const activeKeys = [];
  for (const key of aliases) {
    const count = Number(getWarns(groupJid, key) || 0);
    if (count > 0) {
      total += count;
      activeKeys.push({ key, count });
    }
  }
  return { total, activeKeys };
}

export async function isSenderAdminOrOwner(sock, from, participants, sender, msg) {
  if (isAdmin(participants, sender) || checkIfOwner(sender, msg)) {
    return true;
  }
  const candidates = await resolveSenderCandidates(sock, from, sender, msg);
  return candidates.some((c) => isAdmin(participants, c) || (isPhoneJid(c) && checkIfOwner(c)));
}

export async function handleWarnCommand(sock, msg, args, sender, mentioned) {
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

  const { primary, aliases, resolved } = collectWarnTarget(groupMetadata, target);

  if (aliases.some((c) => isPhoneJid(c) && checkIfOwner(c))) {
    return sock.sendMessage(from, { text: aviso('Não é possível advertir o dono do bot!') }, { quoted: msg });
  }

  const { activeKeys } = getEffectiveWarns(from, aliases);
  const storageKey = activeKeys[0]?.key || primary;
  await addWarn(from, storageKey);
  const { total: count } = getEffectiveWarns(from, aliases);

  if (count >= MAX_WARNS) {
    for (const key of aliases) {
      await resetWarns(from, key);
    }
    const actionJid = primary;
    if (isBotAdmin(participants, sock) && resolved) {
      try {
        if (isAdmin(participants, target)) {
          await sock.groupParticipantsUpdate(from, [actionJid], 'demote');
        }
        await sock.groupParticipantsUpdate(from, [actionJid], 'remove');
        return sock.sendMessage(from, {
          text: sucesso(`@${actionJid.split('@')[0]} atingiu *${MAX_WARNS}/${MAX_WARNS}* advertências e foi removido do grupo.`),
          mentions: [actionJid]
        }, { quoted: msg });
      } catch (err) {
        console.error('Erro ao remover membro com max advertências:', err);
      }
    }
    return sock.sendMessage(from, {
      text: aviso(`@${actionJid.split('@')[0]} atingiu *${MAX_WARNS}/${MAX_WARNS}* advertências, mas não tenho permissão para removê-lo.`),
      mentions: [actionJid]
    }, { quoted: msg });
  }

  return sock.sendMessage(from, {
    text: `${sucesso(`@${primary.split('@')[0]} recebeu uma advertência.`)}\n\n${linha('Total', `${count}/${MAX_WARNS}`)}`,
    mentions: [primary]
  }, { quoted: msg });
}
