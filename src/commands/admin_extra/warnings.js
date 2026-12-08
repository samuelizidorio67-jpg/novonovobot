import { extractContextInfo } from '../../utils/viewOnceManager.js';
import { grupoApenas } from '../../config/messages.js';
import { MAX_WARNS, collectWarnTarget, getEffectiveWarns } from './warn.js';

export async function handleWarningsCommand(sock, msg, args, sender, mentioned) {
  const from = msg.key.remoteJid;
  if (!from.endsWith('@g.us')) {
    return sock.sendMessage(from, { text: grupoApenas() }, { quoted: msg });
  }

  const contextInfo = extractContextInfo(msg);
  const target = mentioned[0] || contextInfo?.participant || sender;

  let groupMetadata = null;
  try {
    if (sock?.groupMetadata) {
      groupMetadata = await sock.groupMetadata(from);
    }
  } catch (_) {}

  const { primary, aliases } = collectWarnTarget(groupMetadata, target);
  const { total: count } = getEffectiveWarns(from, aliases);

  return sock.sendMessage(from, {
    text: `📋 @${primary.split('@')[0]} possui *${count}/${MAX_WARNS}* advertências neste grupo.`,
    mentions: [primary]
  }, { quoted: msg });
}
