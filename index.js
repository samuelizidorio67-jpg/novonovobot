import 'dotenv/config';
import fs from 'fs';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import http from 'http';
import { loadDatabase } from './src/database.js';
import { initSqlite } from './src/database/sqlite.js';
import { ensureDataDir, SESSION_DIR, IS_PERSISTENT, DATA_DIR } from './src/config/paths.js';
import { criarCacheDeTentativas, instalarFiltroDeRuidoDeSessao, criarRegistradorDeFalhas, resolverVersaoWaWeb } from './src/utils/sessionTools.js';
import { ensureLatestYtDlp } from './src/utils/helpers.js';
import { recordIncomingViewOnce, recordUnavailableViewOnce, isAbsentContentStub, recordRawMessageNode, recordUpsertTrace } from './src/utils/viewOnceManager.js';
import { handleMessages } from './src/messageHandler.js';
import { startReminderScheduler } from './src/commands/seiha/lembrete.js';
import queueManager from './src/queue/QueueManager.js';

// Cache global de tentativas de retry para evitar loops de mensagens não descriptografadas.
const msgRetryCounterCache = criarCacheDeTentativas();

// Troca os stack traces de Bad MAC por um resumo periódico no log.
instalarFiltroDeRuidoDeSessao();

// Guarda as últimas mensagens por ID. O Baileys usa isso para reenviar/decifrar
// retries e para ler o voto de enquetes. Antes devolvíamos um texto falso.
const mensagensRecentes = new Map();
function guardarMensagem(chave, mensagem) {
  if (!chave?.id || !mensagem) return;
  mensagensRecentes.set(chave.id, mensagem);
  if (mensagensRecentes.size > 500) {
    mensagensRecentes.delete(mensagensRecentes.keys().next().value);
  }
}

// Marca o horário de início do bot
global.botStartTime = Date.now();

// Servidor HTTP leve para responder aos health-checks do Fly.io e servir o QR Code no navegador
const HTTP_PORT = process.env.PORT || 8080;
const server = http.createServer((req, res) => {
  if (req.url === '/qr' || req.url === '/qr.png') {
    if (fs.existsSync('./qrcode.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return fs.createReadStream('./qrcode.png').pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h3>Bot já conectado ou gerando QR Code... Recarregue em alguns segundos.</h3>');
    }
  }

  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({
    status: 'online',
    name: 'Seiha',
    uptime_seconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    qr_code_url: '/qr'
  }));
});

server.listen(HTTP_PORT, () => {
  console.log(`🌐 Servidor HTTP de monitoramento ativo na porta ${HTTP_PORT}`);
});

async function startBot() {
  // Prepara diretório de dados (no Railway com volume: mantém sessão e
  // banco entre deploys; sem volume, comporta-se como antes)
  ensureDataDir();
  if (IS_PERSISTENT) console.log(`💾 Persistência em volume: ${DATA_DIR}`);
  ensureLatestYtDlp().catch(() => {});

  // Carrega banco de dados local centralizado
  await loadDatabase();
  await initSqlite();

  const logger = pino({ level: 'silent' });

  // Define diretório de sessão para salvar as credenciais de autenticação
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

  // Obtém a versão mais recente do WhatsApp Web (evitando o 404/isLatest=false silencioso do Baileys 6.x)
  let version;
  const versaoInfo = await resolverVersaoWaWeb({
    fetchBaileysVersion: fetchLatestBaileysVersion
  });
  if (versaoInfo.isLatest && versaoInfo.version) {
    version = versaoInfo.version;
    console.log(`🌐 Usando a versão do WhatsApp Web: v${version.join('.')} (fonte: ${versaoInfo.fonte})`);
  } else {
    console.warn(`⚠️ Não foi possível buscar a versão mais recente do WA Web (${versaoInfo.erros.join(' | ') || 'sem detalhes'}). Usando padrão interno do Baileys.`);
  }

  // Chaves Signal com cache (usadas no socket e no reset de sessão)
  const keys = makeCacheableSignalKeyStore(state.keys, logger);

  // Quando uma conversa falha várias vezes seguidas, descarta as chaves dela
  // para o WhatsApp renegociar a sessão na próxima mensagem.
  const registrarFalhaDeDescriptografia = criarRegistradorDeFalhas({
    aoExceder: async (jid) => {
      await keys.set({ session: { [jid]: null } });
      console.warn(`♻️ [sessão] Chaves de ${jid} descartadas para renegociar a sessão.`);
    }
  });

  // Inicializa o socket do Baileys com cache de chaves Signal e tratamento de retries
  const rawSock = makeWASocket({
    ...(version ? { version } : {}),
    auth: {
      creds: state.creds,
      keys
    },
    logger,
    browser: ['Mac OS', 'Chrome', '10.15.7'], // Perfil de navegador compativel com WA Business
    markOnlineOnConnect: true,
    syncFullHistory: false,
    generateHighQualityLinkPreview: true,
    msgRetryCounterCache,
    getMessage: async (key) => mensagensRecentes.get(key.id)
  });

  const sock = queueManager.wrapSocket(rawSock);

  // Inspeciona pacotes brutos de mensagem (somente leitura) para detectar <unavailable> antes do delay/PDO do Baileys
  if (rawSock?.ws?.on) {
    rawSock.ws.on('CB:message', (node) => {
      try {
        recordRawMessageNode(node);
      } catch (_) {}
    });
  }

  // Atualiza as credenciais sempre que houver mudança (ex: conexão estabelecida)
  sock.ev.on('creds.update', saveCreds);

  // Monitora alterações na conexão
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Se o QR Code estiver disponível no update
    if (qr) {
      console.log('\n✨ ESCANEIE O QR CODE ABAIXO COM O WHATSAPP DO SEU CELULAR:');
      qrcode.generate(qr, { small: true });
      console.log('Dica: Abra o WhatsApp > Configurações/Três Pontinhos > Dispositivos Conectados > Conectar um Dispositivo.\n');
      
      // Salva o QR Code como arquivo de imagem para evitar problemas de visualização em telas pequenas ou desconfigurações do terminal
      QRCode.toFile('./qrcode.png', qr, (err) => {
        if (err) {
          console.error('Erro ao salvar o QR Code em arquivo de imagem:', err);
        } else {
          console.log('📂 Um arquivo chamado "qrcode.png" foi gerado na pasta do seu bot de WhatsApp.');
          console.log('Caso o QR Code acima esteja cortado ou muito grande na sua tela, abra o arquivo "qrcode.png" que está na pasta do seu bot e escaneie o QR Code pela imagem!\n');
        }
      });
    }

    if (connection === 'close') {
      // Determina se deve tentar reconectar
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      
      console.log(`🔌 Conexão fechada. Código: ${statusCode}. Reconectando: ${shouldReconnect}`);
      
      if (shouldReconnect) {
        // Tenta reconectar após 3 segundos
        setTimeout(() => startBot(), 3000);
      } else {
        console.log('❌ A sessão antiga foi deslogada pelo WhatsApp. Limpando credenciais antigas para novo login...');
        try {
          if (fs.existsSync(SESSION_DIR)) {
            fs.rmSync(SESSION_DIR, { recursive: true, force: true });
          }
          fs.mkdirSync(SESSION_DIR, { recursive: true });
        } catch (e) {
          console.error('Erro ao limpar pasta session:', e.message);
        }
        setTimeout(() => startBot(), 3000);
      }
    } else if (connection === 'open') {
      console.log('\n╔════════════════════════════════════════╗');
      console.log('║ 🤖 SEIHA CONECTADO COM SUCESSO!         ║');
      console.log('║                                        ║');
      console.log('║ Digite os comandos no WhatsApp para    ║');
      console.log('║ interagir com o bot.                   ║');
      console.log('╚════════════════════════════════════════╝\n');

      startReminderScheduler(sock);
    }
  });

  // Escuta novas mensagens recebidas (suporte a mensagens de notificação e append no PV)
  sock.ev.on('messages.upsert', async (m) => {
    if (m.type === 'notify' || m.type === 'append') {
      for (const msg of m.messages) {
        guardarMensagem(msg.key, msg.message);
        recordUpsertTrace(msg);

        // Sem conteúdo: pode ser view_once indisponível para dispositivo conectado, stub sem nó ou Bad MAC.
        if (!msg.message) {
          if (msg.key?.isViewOnce) {
            recordUnavailableViewOnce(msg, null, { reason: 'view_once' });
            console.warn(`⚠️ [ver] Mídia de visualização única indisponível para o dispositivo conectado (chat=${msg.key.remoteJid}, id=${msg.key.id}).`);
            continue;
          }
          if (isAbsentContentStub(msg)) {
            recordUnavailableViewOnce(msg, null, { onlyById: true, reason: 'absent_node' });
            console.warn(`⚠️ [ver] Mensagem recebida sem conteúdo do WhatsApp (Message absent from node | chat=${msg.key.remoteJid}, id=${msg.key.id}).`);
            continue;
          }
          registrarFalhaDeDescriptografia(msg.key);
          continue;
        }

        // Registra visualização única imediatamente antes de qualquer resolução assíncrona no handleMessages
        recordIncomingViewOnce(msg);

        try {
          await handleMessages(sock, msg);
        } catch (err) {
          console.error('Erro ao processar mensagem no loop principal:', err);
        }
      }
    }
  });

  // Captura atualizações de mensagens (ex: reenvio/descriptografia tardia de visualização única)
  sock.ev.on('messages.update', (updates) => {
    for (const item of updates || []) {
      if (item?.update?.message && item?.key) {
        const updatedMsg = { key: item.key, message: item.update.message };
        recordUpsertTrace(updatedMsg);
        recordIncomingViewOnce(updatedMsg);
      }
    }
  });
}

// Inicia o bot
startBot().catch(err => {
  console.error('Erro ao iniciar o bot:', err);
});
