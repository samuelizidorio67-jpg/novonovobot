import assert from 'assert';
import {
  resolverVersaoWaWeb,
  WA_WEB_SW_URL,
  BAILEYS_MONOREPO_VERSION_URL,
} from '../src/utils/sessionTools.js';

console.log('🧪 Iniciando testes de resolução da versão do WhatsApp Web...');

// 1. Fonte primária: extrai client_revision escapado de web.whatsapp.com/sw.js com headers anti-bot
{
  let capturedUrl = null;
  let capturedConfig = null;
  const httpGet = async (url, config) => {
    capturedUrl = url;
    capturedConfig = config;
    return { data: 'self.__BUILD__ = "{\\"client_revision\\":1057574009,\\"foo\\":1}";' };
  };

  const res = await resolverVersaoWaWeb({ httpGet, timeout: 4321 });
  assert.strictEqual(capturedUrl, WA_WEB_SW_URL);
  assert.strictEqual(capturedConfig.responseType, 'text');
  assert.strictEqual(capturedConfig.timeout, 4321);
  assert.strictEqual(capturedConfig.headers['sec-fetch-site'], 'none');
  assert.match(capturedConfig.headers['user-agent'], /Chrome\//);
  assert.deepStrictEqual(res.version, [2, 3000, 1057574009]);
  assert.strictEqual(res.isLatest, true);
  assert.strictEqual(res.fonte, 'wa-web');
  assert.deepStrictEqual(res.erros, []);
}

// 2. Fonte primária também aceita client_revision sem escape e com espaços
{
  const httpGet = async () => ({ data: '{"client_revision": 1057999111}' });
  const res = await resolverVersaoWaWeb({ httpGet });
  assert.deepStrictEqual(res.version, [2, 3000, 1057999111]);
  assert.strictEqual(res.isLatest, true);
  assert.strictEqual(res.fonte, 'wa-web');
}

// 3. Fallback para baileys-version.json do monorepo quando sw.js falha (ex.: 403 em datacenter)
{
  const calls = [];
  const httpGet = async (url) => {
    calls.push(url);
    if (url === WA_WEB_SW_URL) {
      throw new Error('Request failed with status code 403');
    }
    if (url === BAILEYS_MONOREPO_VERSION_URL) {
      return { data: { version: [2, 3000, 1056491763] } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  const res = await resolverVersaoWaWeb({ httpGet });
  assert.deepStrictEqual(calls, [WA_WEB_SW_URL, BAILEYS_MONOREPO_VERSION_URL]);
  assert.deepStrictEqual(res.version, [2, 3000, 1056491763]);
  assert.strictEqual(res.isLatest, true);
  assert.strictEqual(res.fonte, 'baileys-github');
  assert.strictEqual(res.erros.length, 1);
  assert.match(res.erros[0], /403/);
}

// 4. Fallback do monorepo aceita JSON vindo como string quando sw.js não tem client_revision
{
  const httpGet = async (url) => {
    if (url === WA_WEB_SW_URL) return { data: 'console.log("sem revisao");' };
    return { data: '{"version":[2,3000,1056491763]}' };
  };

  const res = await resolverVersaoWaWeb({ httpGet });
  assert.deepStrictEqual(res.version, [2, 3000, 1056491763]);
  assert.strictEqual(res.isLatest, true);
  assert.strictEqual(res.fonte, 'baileys-github');
  assert.strictEqual(res.erros.length, 1);
}

// 5. Fallback do monorepo com payload inválido segue para fetchBaileysVersion quando isLatest=true
{
  const httpGet = async (url) => {
    if (url === WA_WEB_SW_URL) throw new Error('timeout');
    return { data: { version: [2, 3000, 'invalido'] } };
  };
  const fetchBaileysVersion = async () => ({
    version: [2, 3000, 1060000000],
    isLatest: true,
  });

  const res = await resolverVersaoWaWeb({ httpGet, fetchBaileysVersion });
  assert.deepStrictEqual(res.version, [2, 3000, 1060000000]);
  assert.strictEqual(res.isLatest, true);
  assert.strictEqual(res.fonte, 'baileys');
  assert.strictEqual(res.erros.length, 2);
}

// 6. Regressão 405: rejeita silencioso isLatest=false do fetchLatestBaileysVersion (URL 404 -> v2.3000.1023223821)
{
  const httpGet = async (url) => {
    if (url === WA_WEB_SW_URL) throw new Error('network error');
    throw new Error('Request failed with status code 404');
  };
  const fetchBaileysVersion = async () => ({
    version: [2, 3000, 1023223821],
    isLatest: false,
    error: new Error('Request failed with status code 404'),
  });

  const res = await resolverVersaoWaWeb({ httpGet, fetchBaileysVersion });
  assert.strictEqual(res.version, undefined);
  assert.strictEqual(res.isLatest, false);
  assert.strictEqual(res.fonte, 'padrao-interno');
  assert.strictEqual(res.erros.length, 3);
  assert.match(res.erros[2], /404/);
}

console.log('✅ Todos os testes de resolução da versão do WhatsApp Web passaram!');
