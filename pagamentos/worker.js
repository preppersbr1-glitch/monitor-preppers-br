// ═══════════════════════════════════════════════════════════════════════════
//  PREPPERS BR — Pagamentos (Cloudflare Worker)
//  Assinatura recorrente no cartão pelo Mercado Pago → libera o nível no Firebase.
//
//  Rotas
//    GET  /            situação da configuração (sem mostrar nenhum segredo)
//    POST /assinar     { plano: "operador"|"comando", periodo: "mensal"|"anual" }
//                      Authorization: Bearer <token de login do Firebase>
//                      → { url } do checkout do Mercado Pago
//    POST /cancelar    Authorization: Bearer <token>  → cancela a assinatura do próprio membro
//    POST /webhook     avisos do Mercado Pago (assinaturas e cobranças)
//    GET  /admin/cursos  lista as aulas pagas publicadas      } Authorization: Bearer <ADMIN_TOKEN>
//    POST /admin/cursos  { "<slug>": { title, html }, ... }    } só grava em cursos/<slug>
//
//  Alertas push (Web Push padrão, sem serviço extra; veja "ALERTAS PUSH" mais abaixo)
//    GET  /push/chave        chave pública para o navegador assinar os alertas
//    GET  /alertas           últimos alertas enviados (público)
//    POST /push/estado | /push/registrar | /push/prefs | /push/remover | /push/teste | /push/mentoria
//                            Authorization: Bearer <token de login do Firebase>
//    POST /admin/alerta      { titulo, texto, link, uf }   } só o administrador do site
//    POST /admin/push        resumo dos alertas            } (login com o e-mail de admin)
//    POST /admin/conferir    { uid } consulta a assinatura do membro no Mercado Pago e atualiza o plano
//
//  Depoimentos do Guia (página de venda)
//    GET  /depoimentos       aprovados (público)
//    POST /depoimento        envia um depoimento (sem login; vai para aprovação)
//    POST /admin/depoimentos { acao: listar|aprovar|recusar|apagar, id, verificado }   } só o administrador
//  Gatilho agendado (Cloudflare → Worker → Settings → Triggers → Cron: "* * * * *"):
//    verifica terremotos (USGS) e tempestades solares (NOAA) e entrega a fila de alertas.
//
//  Segredos (Cloudflare → Worker → Settings → Variables and Secrets, tipo "Secret")
//    MP_ACCESS_TOKEN           Access Token do Mercado Pago (de teste ou de produção)
//    MP_WEBHOOK_SECRET         "Assinatura secreta" dos Webhooks do Mercado Pago
//    FIREBASE_SERVICE_ACCOUNT  conteúdo inteiro do JSON da conta de serviço do Firebase
//      ou, se o painel disser que é grande demais, em duas partes:
//    FIREBASE_CLIENT_EMAIL     o "client_email" do JSON
//    FIREBASE_PRIVATE_KEY      o "private_key" do JSON (de -----BEGIN até END PRIVATE KEY-----)
//  Opcionais (tipo "Text")
//    MP_PAYER_EMAIL_TESTE      só em teste: e-mail do usuário comprador de teste do Mercado Pago
//    ADMIN_TOKEN (Secret)      senha de publicação das aulas pagas (mín. 32 caracteres). Sem ela, /admin fica desligado.
//    SITE_URL, FIREBASE_PROJECT_ID, FIREBASE_DB_URL, ORIGENS_EXTRAS (separadas por vírgula)
//
//  Nada aqui confia no site: o preço vem desta tabela e o nível só muda depois de
//  consultar a assinatura direto na API do Mercado Pago.
// ═══════════════════════════════════════════════════════════════════════════

const PADRAO = {
  SITE_URL: 'https://preppersbr.com',
  FIREBASE_PROJECT_ID: 'comunidade-preppers-br-f5253',
  FIREBASE_DB_URL: 'https://comunidade-preppers-br-f5253-default-rtdb.firebaseio.com',
  MP_API: 'https://api.mercadopago.com',
};

// Preços em reais. Mudou aqui, muda para as próximas assinaturas (as já feitas mantêm o valor).
const PLANOS = {
  operador: { nome: 'Operador', mensal: 9.90, anual: 99 },
  comando: { nome: 'Comando', mensal: 29.90, anual: 299 },
};
const MESES = { mensal: 1, anual: 12 };
const TOLERANCIA_DIAS = 3;   // dias de acesso além da próxima cobrança (atraso de processamento do cartão)

const cfg = (env, k) => (env && env[k]) || PADRAO[k];
// muda a cada atualização: aparece em GET / e no Admin, para conferir se a Cloudflare está com o código novo
const VERSAO_WORKER = '2026-12-04.1';

export default {
  async scheduled(evento, env, ctx) {
    // um minuto por hora fica para os e-mails (o limite de chamadas por execução é dividido assim)
    const quando = new Date(evento && evento.scheduledTime || Date.now()), min = quando.getUTCMinutes(), hora = quando.getUTCHours();
    // Daily Preppers às 7h02 de Brasília (10h02 UTC); 7h32 tenta de novo se não saiu
    if (hora === 10 && (min === 2 || min === 32)) ctx.waitUntil(rodarDaily(env).catch(e => console.error('daily', e.message)));
    else if (min === 7) ctx.waitUntil(rodarEmails(env).catch(e => console.error('emails', e.message)));
    else ctx.waitUntil(rodarAlertas(env).catch(e => console.error('alertas', e.message)));
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (req.method === 'GET' && url.pathname === '/') return json(status(env), 200, cors);
      if (req.method === 'POST' && url.pathname === '/assinar') return json(await assinar(req, env), 200, cors);
      if (req.method === 'POST' && url.pathname === '/cancelar') return json(await cancelar(req, env), 200, cors);
      if (req.method === 'POST' && url.pathname === '/webhook') return json(await webhook(req, env, url), 200, {});
      if (url.pathname === '/admin/cursos' && (req.method === 'GET' || req.method === 'POST')) return json(await adminCursos(req, env), 200, {});
      if (req.method === 'GET' && url.pathname === '/push/chave') return json({ chave: (await chavesVapid(env)).publica }, 200, cors);
      if (req.method === 'GET' && url.pathname === '/alertas') return json(await ultimosAlertas(env), 200, { ...cors, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=60' });
      if (req.method === 'POST' && ROTAS_PUSH[url.pathname]) return json(await ROTAS_PUSH[url.pathname](req, env, ctx), 200, cors);
      if (req.method === 'GET' && url.pathname === '/depoimentos') return json(await depoimentosPublicos(env), 200, { ...cors, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=60' });
      if (req.method === 'POST' && url.pathname === '/depoimento') return json(await novoDepoimento(req, env, ctx), 200, cors);
      if (req.method === 'POST' && url.pathname === '/admin/depoimentos') return json(await adminDepoimentos(req, env), 200, cors);
      if (url.pathname === '/descadastrar' && (req.method === 'GET' || req.method === 'POST')) return await descadastrar(req, env, url);
      if (req.method === 'POST' && url.pathname === '/hotmart') return json(await hotmartWebhook(req, env), 200, {});
      if (req.method === 'POST' && url.pathname === '/admin/email') return json(await adminEmail(req, env), 200, cors);
      if (req.method === 'POST' && url.pathname === '/daily/inscrever') return json(await dailyInscrever(req, env), 200, cors);
      if (req.method === 'POST' && (url.pathname === '/daily/estado' || url.pathname === '/daily/cancelar')) return json(await dailyConta(req, env, url.pathname.slice(7)), 200, cors);
      if ((url.pathname === '/daily/entrar' || url.pathname === '/daily/sair') && (req.method === 'GET' || req.method === 'POST')) return await dailyLink(req, env, url, url.pathname.slice(7));
      return json({ erro: 'não encontrado' }, 404, cors);
    } catch (e) {
      const st = e.status || 500;
      if (st >= 500) console.error('erro', url.pathname, e.message);
      return json({ erro: e.publico || 'Erro interno. Tente de novo em instantes.' }, st, cors);
    }
  },
};

// ── utilidades ─────────────────────────────────────────────────────────────
function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}
function falha(status, publico) { const e = new Error(publico); e.status = status; e.publico = publico; return e; }
function corsHeaders(req, env) {
  const site = cfg(env, 'SITE_URL');
  const ok = [site, site.replace('://', '://www.')].concat(((env && env.ORIGENS_EXTRAS) || '').split(',').map(s => s.trim()).filter(Boolean));
  const origem = req.headers.get('Origin');
  return ok.includes(origem)
    ? { 'Access-Control-Allow-Origin': origem, 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
    : { Vary: 'Origin' };
}
// Conta de serviço: JSON inteiro ou as duas partes separadas
function contaServico(env) {
  if (env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) return { client_email: env.FIREBASE_CLIENT_EMAIL.trim(), private_key: env.FIREBASE_PRIVATE_KEY };
  try { const j = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT || ''); if (j.client_email && j.private_key) return j; } catch (e) {}
  return null;
}
function status(env) {
  const sa = !!contaServico(env);
  const tk = env.MP_ACCESS_TOKEN || '';
  return {
    servico: 'preppers-pagamentos',
    versao: VERSAO_WORKER,
    mercado_pago: tk ? (tk.startsWith('TEST-') ? 'configurado (chave TEST-)' : 'configurado (chave APP_USR-: produção ou vendedor de teste)') : 'FALTA MP_ACCESS_TOKEN',
    webhook_assinatura: env.MP_WEBHOOK_SECRET ? 'configurada' : 'FALTA MP_WEBHOOK_SECRET',
    firebase: sa ? 'configurado' : 'FALTA FIREBASE_SERVICE_ACCOUNT (JSON inteiro) ou FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY',
    comprador_teste: env.MP_PAYER_EMAIL_TESTE ? 'definido' : 'não definido',
    publicacao_aulas: (env.ADMIN_TOKEN || '').length >= 32 ? 'ligada' : 'desligada (sem ADMIN_TOKEN)',
    alertas_push: 'ligados (versão ' + VERSAO_ALERTAS + ')',
    email_brevo: env.BREVO_API_KEY ? 'configurado' : 'FALTA BREVO_API_KEY',
    hotmart: env.HOTMART_HOTTOK ? 'configurado' : 'não configurado',
  };
}
const b64u = {
  enc(buf) { let s = ''; new Uint8Array(buf).forEach(b => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  encStr(str) { return b64u.enc(new TextEncoder().encode(str)); },
  dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; },
};

// ── login do Firebase (token de ID do usuário) ─────────────────────────────
let chavesGoogle = { at: 0, keys: null };
async function chavesFirebase() {
  if (chavesGoogle.keys && Date.now() - chavesGoogle.at < 3600e3) return chavesGoogle.keys;
  const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('chaves do Google indisponíveis');
  chavesGoogle = { at: Date.now(), keys: (await r.json()).keys };
  return chavesGoogle.keys;
}
async function usuario(req, env) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer (.+)$/);
  if (!m) throw falha(401, 'Faça login para continuar.');
  const partes = m[1].split('.');
  if (partes.length !== 3) throw falha(401, 'Login inválido. Entre de novo.');
  let cab, dados;
  try { cab = JSON.parse(new TextDecoder().decode(b64u.dec(partes[0]))); dados = JSON.parse(new TextDecoder().decode(b64u.dec(partes[1]))); }
  catch (e) { throw falha(401, 'Login inválido. Entre de novo.'); }
  const proj = cfg(env, 'FIREBASE_PROJECT_ID'), agora = Date.now() / 1000;
  if (cab.alg !== 'RS256' || dados.aud !== proj || dados.iss !== 'https://securetoken.google.com/' + proj ||
      !dados.sub || dados.exp < agora || dados.iat > agora + 300) throw falha(401, 'Seu login expirou. Entre de novo.');
  const jwk = (await chavesFirebase()).find(k => k.kid === cab.kid);
  if (!jwk) throw falha(401, 'Seu login expirou. Entre de novo.');
  const chave = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', chave, b64u.dec(partes[2]), new TextEncoder().encode(partes[0] + '.' + partes[1]));
  if (!ok) throw falha(401, 'Login inválido. Entre de novo.');
  return { uid: dados.sub, email: dados.email || '', verificado: dados.email_verified === true };
}

// ── Firebase como administrador (conta de serviço) ─────────────────────────
let tokenAdm = { exp: 0, tk: '' }, tokenAdmP = null;
// várias consultas ao mesmo tempo dividem um só pedido de token (o plano grátis da Cloudflare permite 50 chamadas por execução)
async function tokenFirebase(env) {
  if (tokenAdm.tk && Date.now() < tokenAdm.exp - 60e3) return tokenAdm.tk;
  if (!tokenAdmP) tokenAdmP = tokenFirebaseBuscar(env).finally(() => { tokenAdmP = null; });
  return tokenAdmP;
}
async function tokenFirebaseBuscar(env) {
  if (tokenAdm.tk && Date.now() < tokenAdm.exp - 60e3) return tokenAdm.tk;
  const sa = contaServico(env);
  if (!sa) throw new Error('conta de serviço do Firebase ausente ou inválida');
  const agora = Math.floor(Date.now() / 1000);
  const corpo = b64u.encStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64u.encStr(JSON.stringify({
    iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
  }));
  const pem = sa.private_key.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const chave = await crypto.subtle.importKey('pkcs8', b64u.dec(pem.replace(/\+/g, '-').replace(/\//g, '_')), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', chave, new TextEncoder().encode(corpo));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + corpo + '.' + b64u.enc(sig),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('Google recusou a conta de serviço: ' + (j.error_description || j.error || r.status));
  tokenAdm = { tk: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokenAdm.tk;
}
async function db(env, metodo, caminho, corpo) {
  const [rota, consulta] = caminho.split('?');
  const u = urlDb(env, rota);   // ?ns= do emulador vem junto
  new URLSearchParams(consulta || '').forEach((v, k) => u.searchParams.set(k, v));
  const r = await fetch(u, { method: metodo, headers: { Authorization: 'Bearer ' + await tokenFirebase(env), 'Content-Type': 'application/json' }, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  if (!r.ok) throw new Error('Firebase ' + metodo + ' ' + caminho + ': ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}

// ── Mercado Pago ───────────────────────────────────────────────────────────
async function mp(env, metodo, caminho, corpo) {
  if (!env.MP_ACCESS_TOKEN) throw falha(503, 'Pagamentos ainda não configurados. Avise o administrador.');
  const r = await fetch(cfg(env, 'MP_API') + caminho, {
    method: metodo,
    headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN, 'Content-Type': 'application/json', 'X-Idempotency-Key': crypto.randomUUID() },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error('Mercado Pago ' + metodo + ' ' + caminho + ': ' + r.status + ' ' + JSON.stringify(j).slice(0, 300));
    e.status = r.status === 404 ? 404 : 502; e.mp = j; throw e;
  }
  return j;
}

async function assinar(req, env) {
  const u = await usuario(req, env);
  let pedido = {};
  try { pedido = await req.json(); } catch (e) {}
  const plano = PLANOS[pedido.plano], periodo = pedido.periodo;
  if (!plano || !MESES[periodo]) throw falha(400, 'Plano inválido.');
  const email = env.MP_PAYER_EMAIL_TESTE || u.email;
  if (!email) throw falha(400, 'Sua conta precisa de um e-mail para assinar.');
  // já tem assinatura ativa? evita cobrar duas vezes
  const atual = await db(env, 'GET', 'members/' + u.uid + '/sub');
  if (atual && atual.status === 'authorized') throw falha(409, 'Você já tem uma assinatura ativa. Cancele a atual antes de trocar de plano.');
  const valor = plano[periodo];
  const pa = await mp(env, 'POST', '/preapproval', {
    reason: 'Preppers BR — Plano ' + plano.nome + ' (' + periodo + ')',
    external_reference: u.uid + '|' + pedido.plano + '|' + periodo,
    payer_email: email,
    back_url: cfg(env, 'SITE_URL') + '/membros.html?assinatura=retorno',
    auto_recurring: { frequency: MESES[periodo], frequency_type: 'months', transaction_amount: valor, currency_id: 'BRL' },
    status: 'pending',
  });
  await db(env, 'PATCH', 'members/' + u.uid + '/sub', { id: pa.id, status: pa.status || 'pending', plano: pedido.plano, periodo, valor, atualizado: Date.now() });
  return { url: pa.init_point };
}

async function cancelar(req, env) {
  const u = await usuario(req, env);
  const sub = await db(env, 'GET', 'members/' + u.uid + '/sub');
  if (!sub || !sub.id) throw falha(404, 'Nenhuma assinatura encontrada.');
  await mp(env, 'PUT', '/preapproval/' + encodeURIComponent(sub.id), { status: 'cancelled' });
  const r = await sincronizar(env, sub.id);
  return { ok: true, status: r.status, acessoAte: r.paidUntil || null };
}

// Lê a assinatura no Mercado Pago e grava o resultado no Firebase. Nível só sobe com cobrança aprovada;
// cancelada/pausada não tira o acesso já pago: ele termina sozinho em paidUntil (o site confere a data).
async function sincronizar(env, idAssinatura) {
  const pa = await mp(env, 'GET', '/preapproval/' + encodeURIComponent(idAssinatura));
  const [uid, plano, periodo] = String(pa.external_reference || '').split('|');
  if (!/^[A-Za-z0-9]{6,128}$/.test(uid || '') || !PLANOS[plano] || !MESES[periodo]) return { ignorado: 'referência desconhecida' };
  const resumo = pa.summarized || {};
  const sub = {
    id: pa.id, status: pa.status, plano, periodo,
    valor: (pa.auto_recurring && pa.auto_recurring.transaction_amount) || PLANOS[plano][periodo],
    cobrancas: resumo.charged_quantity || 0,
    proxima: pa.next_payment_date ? Date.parse(pa.next_payment_date) : null,
    atualizado: Date.now(),
  };
  const atual = await db(env, 'GET', 'members/' + uid);
  // aviso atrasado de uma assinatura antiga (ex.: cancelou A e assinou B) não sobrescreve a atual
  if (atual && atual.sub && atual.sub.id && atual.sub.id !== pa.id && pa.status !== 'authorized') return { ignorado: 'assinatura antiga', uid };
  const membro = { sub };
  if (pa.status === 'authorized' && sub.cobrancas > 0) {
    const ultima = resumo.last_charged_date ? Date.parse(resumo.last_charged_date) : Date.now();
    const base = Math.max(sub.proxima || 0, ultima + MESES[periodo] * 30 * 864e5);
    membro.level = plano;
    membro.paidUntil = Math.max((atual && atual.paidUntil) || 0, base + TOLERANCIA_DIAS * 864e5);
  }
  await db(env, 'PATCH', 'members/' + uid, membro);
  return { uid, status: pa.status, level: membro.level || null, paidUntil: membro.paidUntil || null };
}

// x-signature: "ts=...,v1=<hmac>"; base: "id:<data.id>;request-id:<x-request-id>;ts:<ts>;"
async function assinaturaValida(req, env, dataId) {
  const sig = req.headers.get('x-signature') || '';
  const p = Object.fromEntries(sig.split(',').map(s => s.trim().split('=')).filter(x => x.length === 2));
  if (!p.ts || !p.v1) return false;
  let base = '';
  if (dataId) base += 'id:' + (/^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId) + ';';
  const rid = req.headers.get('x-request-id');
  if (rid) base += 'request-id:' + rid + ';';
  base += 'ts:' + p.ts + ';';
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.MP_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const h = [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(base)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (h.length !== p.v1.length) return false;
  let d = 0; for (let i = 0; i < h.length; i++) d |= h.charCodeAt(i) ^ p.v1.charCodeAt(i);
  return d === 0;
}

async function webhook(req, env, url) {
  let corpo = {};
  try { corpo = await req.json(); } catch (e) {}
  const tipo = url.searchParams.get('type') || url.searchParams.get('topic') || corpo.type || '';
  const dataId = url.searchParams.get('data.id') || url.searchParams.get('id') || (corpo.data && corpo.data.id) || '';
  if (!env.MP_WEBHOOK_SECRET) throw falha(503, 'webhook sem assinatura configurada');
  if (!(await assinaturaValida(req, env, String(dataId)))) throw falha(401, 'assinatura inválida');
  if (!dataId) return { ignorado: 'sem id' };
  if (tipo === 'subscription_preapproval') return sincronizar(env, dataId);
  if (tipo === 'subscription_authorized_payment') {
    const cobranca = await mp(env, 'GET', '/authorized_payments/' + encodeURIComponent(dataId));
    return cobranca.preapproval_id ? sincronizar(env, cobranca.preapproval_id) : { ignorado: 'cobrança sem assinatura' };
  }
  return { ignorado: tipo || 'tipo desconhecido' };
}

// ── Publicação das aulas pagas (cursos/<slug>) com a senha de publicação ───
async function adminCursos(req, env) {
  const tk = env.ADMIN_TOKEN || '';
  if (tk.length < 32) throw falha(404, 'não encontrado');
  const m = (req.headers.get('Authorization') || '').match(/^Bearer (.+)$/);
  const dado = new TextEncoder().encode(m ? m[1] : ''), certo = new TextEncoder().encode(tk);
  let d = dado.length ^ certo.length;
  for (let i = 0; i < certo.length; i++) d |= certo[i] ^ (dado[i] || 0);
  if (d !== 0) throw falha(401, 'senha de publicação inválida');
  if (req.method === 'GET') {
    const c = (await db(env, 'GET', 'cursos')) || {};
    return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { title: v.title || k, kb: Math.round(((v.html || '').length) / 1024), updatedAt: v.updatedAt || null }]));
  }
  let dados;
  try { dados = await req.json(); } catch (e) { throw falha(400, 'JSON inválido'); }
  const up = {}, nomes = [];
  for (const [slug, c] of Object.entries(dados || {})) {
    if (!/^[a-z0-9-]{2,60}$/.test(slug) || !c || typeof c.html !== 'string' || !c.html.trim() || c.html.length > 500000) throw falha(400, 'curso inválido: ' + slug);
    up[slug] = { title: String(c.title || slug).slice(0, 120), html: c.html, updatedAt: Date.now() };
    nomes.push(slug);
  }
  if (!nomes.length) throw falha(400, 'nenhum curso enviado');
  await db(env, 'PATCH', 'cursos', up);
  return { publicados: nomes };
}

// ═══════════════════════════════════════════════════════════════════════════
//  ALERTAS PUSH — todas as contas do site (Sentinela, Operador, Comando) e o administrador.
//  A Sala de Mentoria continua só para Comando em dia.
//  Web Push padrão (RFC 8030/8291/8292): funciona no Chrome, Edge, Firefox, Android e,
//  com o site adicionado à Tela de Início, no iPhone/iPad. A chave VAPID é criada
//  sozinha na primeira vez e fica em segredos/vapid no Firebase (nenhum visitante lê).
//
//  Banco (só este Worker escreve; as regras não liberam nada disso para o site):
//    push/<uid>        { prefs: { sismo, solar, avisos, mentoria, uf }, tok: { <id>: { s, ts, ua } }, adm }
//    alertas/hist      histórico dos alertas enviados        alertas/fila   entregas pendentes
//    alertas/vistos    eventos já avisados (não repete)      alertas/estado última verificação
// ═══════════════════════════════════════════════════════════════════════════
const VERSAO_ALERTAS = '2';
const ADMIN_EMAIL_PADRAO = 'preppersbr1@gmail.com';
const TIPOS_PUSH = ['sismo', 'solar', 'avisos', 'mentoria'];
const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');
const LOTE = 28;              // entregas por execução (o plano grátis da Cloudflare permite 50 chamadas externas)
const MAX_APARELHOS = 8;

const ehAdmin = (env, u) => u.verificado && u.email && u.email.toLowerCase() === String(env.ADMIN_EMAIL || ADMIN_EMAIL_PADRAO).toLowerCase();
function nivelPago(m) {
  return m && (m.level === 'operador' || m.level === 'comando') && Number(m.paidUntil) > Date.now() ? m.level : '';
}
async function hex(txt) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(txt)))].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function corpoJson(req) { try { return (await req.json()) || {}; } catch (e) { return {}; } }
function limparPrefs(p, anterior) {
  const a = anterior || {}, o = {};
  TIPOS_PUSH.forEach(t => { o[t] = p && typeof p[t] === 'boolean' ? p[t] : (typeof a[t] === 'boolean' ? a[t] : true); });
  const uf = p && 'uf' in p ? p.uf : a.uf;
  o.uf = UFS.includes(uf) ? uf : '';
  return o;
}
function limparAssinatura(s) {
  if (!s || typeof s.endpoint !== 'string' || !s.keys) throw falha(400, 'Assinatura de alertas inválida.');
  let u; try { u = new URL(s.endpoint); } catch (e) { throw falha(400, 'Assinatura de alertas inválida.'); }
  if (u.protocol !== 'https:' || s.endpoint.length > 1000) throw falha(400, 'Assinatura de alertas inválida.');
  const p256dh = String(s.keys.p256dh || ''), auth = String(s.keys.auth || '');
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(auth)) throw falha(400, 'Assinatura de alertas inválida.');
  return { endpoint: s.endpoint, keys: { p256dh, auth } };
}

// ── chave VAPID (criada uma vez, guardada no banco) ────────────────────────
let vapidCache = null, vapidP = null;
async function chavesVapid(env) {
  if (vapidCache) return vapidCache;
  if (!vapidP) vapidP = chavesVapidBuscar(env).catch(e => { vapidP = null; throw e; });
  return vapidP;
}
async function chavesVapidBuscar(env) {
  if (vapidCache) return vapidCache;
  let v = await db(env, 'GET', 'segredos/vapid');
  if (!v || !v.privada || !v.publica) {
    const par = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const novo = { privada: await crypto.subtle.exportKey('jwk', par.privateKey), publica: b64u.enc(await crypto.subtle.exportKey('raw', par.publicKey)), criada: Date.now() };
    // grava só se ainda não existir (duas execuções ao mesmo tempo não criam chaves diferentes)
    const r = await fetch(urlDb(env, 'segredos/vapid'), { method: 'PUT', headers: { Authorization: 'Bearer ' + await tokenFirebase(env), 'Content-Type': 'application/json', 'if-match': 'null_etag' }, body: JSON.stringify(novo) });
    v = r.ok ? novo : await db(env, 'GET', 'segredos/vapid');
    if (!v || !v.privada) throw new Error('não foi possível criar a chave dos alertas');
  }
  vapidCache = { publica: v.publica, privada: await crypto.subtle.importKey('jwk', v.privada, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
  return vapidCache;
}
function urlDb(env, caminho) {
  const base = new URL(cfg(env, 'FIREBASE_DB_URL'));
  const u = new URL(base.origin + base.pathname.replace(/\/$/, '') + '/' + caminho + '.json');
  base.searchParams.forEach((v, k) => u.searchParams.set(k, v));
  return u;
}

// ── Web Push: criptografia aes128gcm (RFC 8291) + assinatura VAPID (RFC 8292) ──
const junta = (...ps) => { const t = ps.reduce((n, p) => n + p.length, 0), o = new Uint8Array(t); let i = 0; ps.forEach(p => { o.set(p, i); i += p.length; }); return o; };
const txt = s => new TextEncoder().encode(s);
async function hmac(chave, dado) {
  const k = await crypto.subtle.importKey('raw', chave, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, dado));
}
async function cifrar(assinatura, texto, sal, parLocal) {
  const uaPub = b64u.dec(assinatura.keys.p256dh), auth = b64u.dec(assinatura.keys.auth);
  const par = parLocal || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', par.publicKey));
  const uaChave = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const segredo = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaChave }, par.privateKey, 256));
  const ikm = await hmac(await hmac(auth, segredo), junta(txt('WebPush: info\0'), uaPub, asPub, [1]));
  sal = sal || crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(sal, ikm);
  const cek = (await hmac(prk, junta(txt('Content-Encoding: aes128gcm\0'), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, junta(txt('Content-Encoding: nonce\0'), [1]))).slice(0, 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cifrado = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, junta(txt(texto), [2])));
  return junta(sal, [0, 0, 16, 0], [asPub.length], asPub, cifrado);
}
async function vapidJwt(env, endpoint) {
  const v = await chavesVapid(env);
  const corpo = b64u.encStr(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' +
    b64u.encStr(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: cfg(env, 'SITE_URL') }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.privada, txt(corpo));
  return 'vapid t=' + corpo + '.' + b64u.enc(sig) + ', k=' + v.publica;
}
// → 'ok' | 'sumiu' (aparelho desinstalou/recusou: apagar) | 'erro ...'
async function enviarPush(env, assinatura, msg) {
  try {
    const corpo = await cifrar(assinatura, JSON.stringify(msg));
    const r = await fetch(assinatura.endpoint, {
      method: 'POST', body: corpo,
      headers: { Authorization: await vapidJwt(env, assinatura.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '43200', Urgency: 'high' },
    });
    if (r.status >= 200 && r.status < 300) return 'ok';
    if (r.status === 404 || r.status === 410) return 'sumiu';
    return 'erro ' + r.status + ' ' + (await r.text()).slice(0, 120);
  } catch (e) { return 'erro ' + e.message; }
}

// ── rotas do site ──────────────────────────────────────────────────────────
async function quem(req, env) {
  const u = await usuario(req, env);
  const adm = ehAdmin(env, u);
  const m = adm ? null : await db(env, 'GET', 'members/' + u.uid);
  // qualquer conta logada recebe alertas; plano pago vencido conta como Sentinela
  const nivel = adm ? 'admin' : (nivelPago(m) || 'sentinela');
  return { u, adm, nivel };
}
const ROTAS_PUSH = {
  '/push/estado': async (req, env) => {
    const { u, nivel } = await quem(req, env);
    const p = (await db(env, 'GET', 'push/' + u.uid)) || {};
    return { pode: true, nivel, prefs: limparPrefs(null, p.prefs), aparelhos: Object.keys(p.tok || {}).length, chave: (await chavesVapid(env)).publica };
  },
  '/push/registrar': async (req, env) => {
    const { u, adm, nivel } = await quem(req, env);
    const b = await corpoJson(req);
    const s = limparAssinatura(b.assinatura);
    const p = (await db(env, 'GET', 'push/' + u.uid)) || {};
    const tok = p.tok || {}, id = await hex(s.endpoint);
    const mudanca = { ['tok/' + id]: { s, ts: Date.now(), ua: String(b.aparelho || '').slice(0, 60) }, prefs: limparPrefs(b.prefs, p.prefs), adm: adm || null };
    // aparelhos demais: sai o mais antigo
    const ids = Object.keys(tok).filter(k => k !== id).sort((a, c) => (tok[a].ts || 0) - (tok[c].ts || 0));
    while (ids.length >= MAX_APARELHOS) mudanca['tok/' + ids.shift()] = null;
    await db(env, 'PATCH', 'push/' + u.uid, mudanca);
    return { ok: true, prefs: mudanca.prefs, aparelhos: Math.min(ids.length + 1, MAX_APARELHOS) };
  },
  '/push/prefs': async (req, env) => {
    const { u, nivel } = await quem(req, env);
    const b = await corpoJson(req);
    const atual = await db(env, 'GET', 'push/' + u.uid + '/prefs');
    const prefs = limparPrefs(b.prefs, atual);
    await db(env, 'PUT', 'push/' + u.uid + '/prefs', prefs);
    return { ok: true, prefs };
  },
  '/push/remover': async (req, env) => {
    const u = await usuario(req, env);
    const b = await corpoJson(req);
    if (b.endpoint) await db(env, 'DELETE', 'push/' + u.uid + '/tok/' + await hex(String(b.endpoint)));
    else await db(env, 'DELETE', 'push/' + u.uid);
    return { ok: true };
  },
  '/push/teste': async (req, env) => {
    const { u, nivel } = await quem(req, env);
    const tok = (await db(env, 'GET', 'push/' + u.uid + '/tok')) || {};
    if (!Object.keys(tok).length) throw falha(404, 'Nenhum aparelho com alertas ativos.');
    const msg = { titulo: '✅ Alertas PREPPERS BR ativos', texto: 'Este aparelho vai receber os alertas que você escolheu.', link: '/membros.html#alertas', tag: 'teste' };
    const res = await Promise.all(Object.entries(tok).map(async ([id, t]) => [id, await enviarPush(env, t.s, msg)]));
    const sumiram = res.filter(r => r[1] === 'sumiu');
    if (sumiram.length) await db(env, 'PATCH', 'push/' + u.uid + '/tok', Object.fromEntries(sumiram.map(r => [r[0], null])));
    const erro = res.find(r => r[1].startsWith('erro'));
    return { enviados: res.filter(r => r[1] === 'ok').length, removidos: sumiram.length, erro: erro ? erro[1] : null };
  },
  // admin respondeu na Sala de Mentoria → avisa o membro; membro Comando escreveu → avisa o admin
  '/push/mentoria': async (req, env, ctx) => {
    const { u, adm, nivel } = await quem(req, env);
    const b = await corpoJson(req);
    const msg = { tipo: 'mentoria', link: '/mentoria.html', tag: 'mentoria' };
    if (adm) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(b.uid || ''))) throw falha(400, 'membro inválido');
      const m = await db(env, 'GET', 'members/' + b.uid);
      if (nivelPago(m) !== 'comando') return { enviados: 0 };
      Object.assign(msg, { titulo: '🎖️ Resposta na Sala de Mentoria', texto: 'O fundador do PREPPERS BR respondeu sua mensagem. Toque para ler.' });
      return { enviados: await enfileirar(env, ctx, msg, (uid, p) => uid === b.uid && p.prefs && p.prefs.mentoria !== false) };
    }
    if (nivel !== 'comando') throw falha(403, 'A Sala de Mentoria é do plano Comando.');
    const ult = await db(env, 'GET', 'alertas/mentoriaAviso/' + u.uid);
    if (ult && Date.now() - ult < 5 * 60e3) return { enviados: 0, aguarde: true };   // no máximo um aviso a cada 5 min por membro
    await db(env, 'PUT', 'alertas/mentoriaAviso/' + u.uid, Date.now());
    const nome = String(b.nome || '').replace(/[<>]/g, '').slice(0, 40) || 'Um membro Comando';
    Object.assign(msg, { titulo: '🎖️ Nova mensagem na Mentoria', texto: nome + ' escreveu na Sala de Mentoria.', link: '/admin.html#mentoria' });
    return { enviados: await enfileirar(env, ctx, msg, (uid, p) => p.adm === true && (!p.prefs || p.prefs.mentoria !== false)) };
  },
  '/admin/alerta': async (req, env, ctx) => {
    const { adm } = await quem(req, env);
    if (!adm) throw falha(403, 'Só o administrador envia alertas.');
    const b = await corpoJson(req);
    const titulo = String(b.titulo || '').trim().slice(0, 80), texto = String(b.texto || '').trim().slice(0, 300);
    if (!titulo || !texto) throw falha(400, 'Escreva o título e o texto do alerta.');
    let link = String(b.link || '').trim();
    if (link && !/^\/[^/]/.test(link) && !/^https:\/\//.test(link)) link = '';
    const uf = UFS.includes(b.uf) ? b.uf : '';
    const msg = { tipo: 'avisos', titulo, texto, link: link || '/', tag: 'aviso-' + Date.now() };
    const n = await enfileirar(env, ctx, msg, (uid, p) => p.prefs && p.prefs.avisos !== false && (!uf || p.prefs.uf === uf || p.adm === true));
    await registrarHist(env, msg, uf);
    return { alvos: n };
  },
  // botão "CONFERIR NO MERCADO PAGO" do Admin: lê a assinatura direto no Mercado Pago e grava o resultado
  '/admin/conferir': async (req, env) => {
    const { adm } = await quem(req, env);
    if (!adm) throw falha(403, 'Só o administrador.');
    const b = await corpoJson(req), uid = String(b.uid || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw falha(400, 'membro inválido');
    const sub = await db(env, 'GET', 'members/' + uid + '/sub');
    if (!sub || !sub.id) throw falha(404, 'Este membro não tem assinatura no Mercado Pago.');
    let r;
    try { r = await sincronizar(env, sub.id); }
    catch (e) {
      if (e.status === 404) return { encontrada: false, aviso: 'O Mercado Pago não encontrou esta assinatura na conta ligada ao Worker. A chave MP_ACCESS_TOKEN pode ser de outra conta (ou de uma conta de teste).' };
      if (e.publico) throw e;
      throw falha(502, 'O Mercado Pago não respondeu como esperado: ' + String((e.mp && (e.mp.message || e.mp.error)) || e.message).slice(0, 160));
    }
    const m = (await db(env, 'GET', 'members/' + uid)) || {};
    const s = m.sub || {};
    return { encontrada: true, status: s.status || null, cobrancas: s.cobrancas || 0, valor: s.valor || null, plano: s.plano || null,
      level: m.level || 'sentinela', paidUntil: m.paidUntil || null, ignorado: r.ignorado || null };
  },
  '/admin/push': async (req, env) => {
    const { adm } = await quem(req, env);
    if (!adm) throw falha(403, 'Só o administrador.');
    const [push, membros, estado, fila] = await Promise.all([db(env, 'GET', 'push'), db(env, 'GET', 'members'), db(env, 'GET', 'alertas/estado'), db(env, 'GET', 'alertas/fila?shallow=true')]);
    const r = { membros: 0, aparelhos: 0, tipos: {}, ufs: {}, estado: estado || null, filaPendente: Object.keys(fila || {}).length };
    Object.entries(push || {}).forEach(([uid, p]) => {
      const n = Object.keys(p.tok || {}).length;
      if (!n) return;
      r.membros++; r.aparelhos += n;
      TIPOS_PUSH.forEach(t => { if (!p.prefs || p.prefs[t] !== false) r.tipos[t] = (r.tipos[t] || 0) + 1; });
      if (p.prefs && p.prefs.uf) r.ufs[p.prefs.uf] = (r.ufs[p.prefs.uf] || 0) + 1;
    });
    r.ultimos = (await ultimosAlertas(env)).alertas;
    return r;
  },
};

// ── fila de entrega ────────────────────────────────────────────────────────
// Monta a lista de aparelhos de quem pode receber (plano pago em dia, ou admin) e entrega o primeiro lote já.
async function enfileirar(env, ctx, msg, filtro, cache, semEntregar) {
  const [push, membros] = cache || await Promise.all([db(env, 'GET', 'push'), db(env, 'GET', 'members')]);
  const alvos = [];
  Object.entries(push || {}).forEach(([uid, p]) => {
    if (!p || !p.tok) return;
    if (msg.tipo && msg.tipo !== 'mentoria' && msg.tipo !== 'avisos' && p.prefs && p.prefs[msg.tipo] === false) return;
    if (!filtro(uid, p)) return;
    Object.entries(p.tok).forEach(([id, t]) => { if (t && t.s) alvos.push({ u: uid, i: id, s: t.s }); });
  });
  if (!alvos.length) return 0;
  await db(env, 'POST', 'alertas/fila', { msg, alvos, criado: Date.now() });
  if (semEntregar) return alvos.length;
  const entrega = entregarFila(env, LOTE - 6).catch(e => console.error('fila', e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(entrega); else await entrega;
  return alvos.length;
}
async function entregarFila(env, orcamento) {
  const fila = await db(env, 'GET', 'alertas/fila?orderBy="$key"&limitToFirst=3');
  if (!fila) return 0;
  let feitos = 0;
  const apagar = {};
  for (const [id, item] of Object.entries(fila)) {
    if (orcamento <= 0) break;
    const alvos = item.alvos || [];
    const agora = alvos.slice(0, orcamento), resto = alvos.slice(orcamento);
    orcamento -= agora.length;
    const msg = { titulo: item.msg.titulo, texto: item.msg.texto, link: item.msg.link || '/', tag: item.msg.tag || '' };
    const res = await Promise.all(agora.map(a => enviarPush(env, a.s, msg)));
    res.forEach((r, k) => { if (r === 'ok') feitos++; else if (r === 'sumiu') apagar['push/' + agora[k].u + '/tok/' + agora[k].i] = null; else console.warn('push', r); });
    apagar['alertas/fila/' + id] = resto.length ? { ...item, alvos: resto } : null;
    if (Date.now() - (item.criado || 0) > 6 * 3600e3) apagar['alertas/fila/' + id] = null;   // velho demais: descarta
  }
  if (Object.keys(apagar).length) await db(env, 'PATCH', '', apagar);
  return feitos;
}
async function registrarHist(env, msg, uf) {
  await db(env, 'POST', 'alertas/hist', { tipo: msg.tipo || 'avisos', titulo: msg.titulo, texto: msg.texto, link: msg.link || '/', uf: uf || null, ts: Date.now() });
}
async function ultimosAlertas(env) {
  const h = (await db(env, 'GET', 'alertas/hist?orderBy="$key"&limitToLast=15')) || {};
  return { alertas: Object.values(h).sort((a, b) => b.ts - a.ts).map(a => ({ tipo: a.tipo, titulo: a.titulo, texto: a.texto, link: a.link, uf: a.uf || null, ts: a.ts })) };
}

// ── verificação automática (gatilho agendado) ──────────────────────────────
const SOL_TXT = {
  7: ['☀️ TEMPESTADE SOLAR FORTE (G3)', 'Índice Kp 7 atingido. GPS e rádio HF podem falhar; redes elétricas em alerta.'],
  8: ['☀️ TEMPESTADE SOLAR SEVERA (G4)', 'Índice Kp 8 atingido. Falhas em GPS, rádio HF e satélites são prováveis. Tenha rádio e lanternas à mão.'],
  9: ['☀️ TEMPESTADE SOLAR EXTREMA (G5)', 'Índice Kp 9 atingido: o nível mais alto da escala da NOAA. Risco a redes elétricas e comunicações.'],
};
function traduzLugar(p) { return String(p || 'local não informado').replace(/ of /g, ' de ').replace(/^near /i, 'perto de '); }
async function eventosSismo() {
  const r = await fetch('https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&minmagnitude=3&orderby=time&limit=200&starttime=' + new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 19), { cf: { cacheTtl: 30 } });
  if (!r.ok) throw new Error('USGS ' + r.status);
  const d = await r.json(), ev = [];
  (d.features || []).forEach(f => {
    const p = f.properties || {}, [lon, lat] = (f.geometry && f.geometry.coordinates) || [0, 0], M = Number(p.mag) || 0;
    const brasil = /brazil/i.test(p.place || '');
    const americaSul = lat > -56 && lat < 13 && lon > -82 && lon < -34;
    if (!(brasil && M >= 3 || americaSul && M >= 6.5 || M >= 7)) return;
    const tsu = p.tsunami === 1 ? ' Há alerta de tsunami: siga as autoridades locais.' : '';
    ev.push({
      chave: 'q_' + f.id, tipo: 'sismo', tag: 'sismo-' + f.id, link: '/defesa-civil.html',
      titulo: (brasil ? '🇧🇷 TREMOR NO BRASIL' : M >= 8 ? '🌍 TERREMOTO GIGANTE' : '🌍 TERREMOTO FORTE') + ' — M' + M.toFixed(1),
      texto: traduzLugar(p.place) + ' · prof. ' + Math.round((f.geometry.coordinates[2]) || 0) + ' km · ' + new Date(p.time).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }) + ' (Brasília).' + tsu,
    });
  });
  return ev;
}
async function eventosSol() {
  const r = await fetch('https://services.swpc.noaa.gov/products/alerts.json', { cf: { cacheTtl: 30 } });
  if (!r.ok) throw new Error('NOAA ' + r.status);
  const ev = [];
  (await r.json()).forEach(a => {
    const t = Date.parse(String(a.issue_datetime || '').replace(' ', 'T') + 'Z');
    if (!(Date.now() - t < 6 * 3600e3)) return;
    const msg = String(a.message || ''), cod = (msg.match(/Message Code:\s*([A-Z0-9]+)/) || [])[1] || '';
    const k = (cod.match(/^ALTK0([7-9])$/) || [])[1];
    if (k) ev.push({ chave: 's_' + cod + '_' + Math.floor(t / 432e5), tipo: 'solar', tag: 'solar-k', link: '/solar.html', titulo: SOL_TXT[k][0], texto: SOL_TXT[k][1] });
    const x = msg.match(/X-ray Class:\s*(X\d+(?:\.\d+)?)/) || (/^SUMX/.test(cod) && msg.match(/exceeded\s+(X\d+)/));
    if (x) ev.push({ chave: 's_X_' + Math.floor(t / 216e5), tipo: 'solar', tag: 'solar-x', link: '/solar.html', titulo: '☀️ EXPLOSÃO SOLAR CLASSE ' + x[1], texto: 'Erupção forte registrada pela NOAA: rádio HF pode ficar mudo por até 1 hora no lado iluminado da Terra.' });
  });
  return ev;
}
async function rodarAlertas(env) {
  const estado = { ts: Date.now(), erros: {} };
  const fontes = await Promise.all([
    eventosSismo().catch(e => { estado.erros.usgs = e.message; return []; }),
    eventosSol().catch(e => { estado.erros.noaa = e.message; return []; }),
  ]);
  const eventos = [].concat(...fontes);
  const vistos = await db(env, 'GET', 'alertas/vistos');
  const mudar = {}, unicos = {};
  const novos = eventos.filter(e => !(vistos && vistos[e.chave]) && !unicos[e.chave] && (unicos[e.chave] = 1));
  // primeira execução: só anota o que já existe (não dispara alertas antigos de uma vez).
  // Depois, no máximo 3 por execução (limite de chamadas da Cloudflare); o resto sai na próxima.
  const agora = vistos ? novos.slice(0, 3) : [];
  (vistos ? agora : novos).forEach(e => { mudar['alertas/vistos/' + e.chave] = Date.now(); });
  // limpa marcas com mais de 30 dias
  Object.entries(vistos || {}).forEach(([k, t]) => { if (Date.now() - t > 30 * 864e5) mudar['alertas/vistos/' + k] = null; });
  if (!vistos) mudar['alertas/vistos/_inicio'] = Date.now();
  estado.novos = agora.length;
  mudar['alertas/estado'] = estado;
  await db(env, 'PATCH', '', mudar);
  if (agora.length) {
    const cache = await Promise.all([db(env, 'GET', 'push'), db(env, 'GET', 'members')]);
    for (const e of agora) {
      const msg = { tipo: e.tipo, titulo: e.titulo, texto: e.texto, link: e.link, tag: e.tag };
      await registrarHist(env, msg);
      await enfileirar(env, null, msg, () => true, cache, true);
    }
  }
  await entregarFila(env, agora.length ? LOTE - 8 : LOTE);
}

// ═══════════════════════════════════════════════════════════════════════════
//  DEPOIMENTOS DO GUIA — prova social da página de venda (guia.html)
//  Quem comprou deixa nota (1 a 5), comentário, nome, cidade e o e-mail da compra.
//  Nada aparece no site antes de o administrador aprovar no Admin. O e-mail serve só para
//  conferir a compra no Hotmart ("compra verificada") e nunca é publicado.
//    depoimentos/pendentes/<id>   aguardando aprovação (com e-mail)
//    depoimentos/aprovados/<id>   públicos (sem e-mail)
//    depoimentos/ip/<hash>        limite de envios por conexão (anti-spam)
// ═══════════════════════════════════════════════════════════════════════════
const MAX_DEPO_DIA = 3;
const limpaTxt = (v, n) => String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
function publicoDepo(id, d) {
  return { id, nome: d.nome, cidade: d.cidade || '', uf: d.uf || '', nota: d.nota, texto: d.texto, ts: d.ts, verificado: d.verificado === true };
}
async function depoimentosPublicos(env) {
  const a = (await db(env, 'GET', 'depoimentos/aprovados')) || {};
  const lista = Object.entries(a).map(([id, d]) => publicoDepo(id, d)).sort((x, y) => (y.verificado ? 1 : 0) - (x.verificado ? 1 : 0) || y.ts - x.ts);   // compra verificada primeiro
  const media = lista.length ? lista.reduce((s, d) => s + d.nota, 0) / lista.length : 0;
  return { total: lista.length, media: Math.round(media * 10) / 10, depoimentos: lista.slice(0, 60) };
}
async function novoDepoimento(req, env, ctx) {
  const b = await corpoJson(req);
  // armadilhas para robôs: campo escondido preenchido ou formulário enviado rápido demais → finge que deu certo
  if (b.site || !(Number(b.tempo) >= 4000)) return { ok: true };
  const nome = limpaTxt(b.nome, 40), cidade = limpaTxt(b.cidade, 40), texto = limpaTxt(b.texto, 800);
  const uf = UFS.includes(b.uf) ? b.uf : '', nota = Math.round(Number(b.nota));
  const email = limpaTxt(b.email, 120).toLowerCase();
  if (nome.length < 2) throw falha(400, 'Escreva seu nome.');
  if (!(nota >= 1 && nota <= 5)) throw falha(400, 'Escolha de 1 a 5 estrelas.');
  if (texto.length < 20) throw falha(400, 'Conte um pouco mais (mínimo de 20 letras).');
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) throw falha(400, 'Informe o e-mail usado na compra.');
  if (b.autorizo !== true) throw falha(400, 'Marque a autorização para publicar seu depoimento.');
  const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'sem-ip';
  const ipH = await hex('depo|' + ip);
  const envios = ((await db(env, 'GET', 'depoimentos/ip/' + ipH)) || []).filter(t => Date.now() - t < 864e5);
  if (envios.length >= MAX_DEPO_DIA) throw falha(429, 'Você já enviou depoimentos hoje. Obrigado! Tente de novo amanhã.');
  envios.push(Date.now());
  await db(env, 'PUT', 'depoimentos/ip/' + ipH, envios);
  await db(env, 'POST', 'depoimentos/pendentes', { nome, cidade, uf, nota, texto, email, ts: Date.now() });
  // avisa o administrador (alerta push) que chegou depoimento para aprovar
  const msg = { tipo: 'mentoria', titulo: '⭐ Novo depoimento do Guia (' + '★'.repeat(nota) + ')', texto: nome + (cidade ? ' · ' + cidade : '') + ': "' + texto.slice(0, 90) + (texto.length > 90 ? '…' : '') + '"', link: '/admin.html#depoimentos', tag: 'depoimento' };
  await enfileirar(env, ctx, msg, (uid, p) => p.adm === true).catch(() => {});
  return { ok: true };
}
async function adminDepoimentos(req, env) {
  const { adm } = await quem(req, env);
  if (!adm) throw falha(403, 'Só o administrador.');
  const b = await corpoJson(req), id = String(b.id || '');
  if (b.acao !== 'listar' && !/^[A-Za-z0-9_-]{6,40}$/.test(id)) throw falha(400, 'depoimento inválido');
  if (b.acao === 'aprovar') {
    const d = await db(env, 'GET', 'depoimentos/pendentes/' + id);
    if (!d) throw falha(404, 'Depoimento não encontrado (já foi aprovado ou recusado?).');
    const pub = { nome: d.nome, cidade: d.cidade || '', uf: d.uf || '', nota: d.nota, texto: d.texto, ts: d.ts, verificado: b.verificado === true, aprovado: Date.now() };
    await db(env, 'PATCH', '', { ['depoimentos/aprovados/' + id]: pub, ['depoimentos/pendentes/' + id]: null });
    return { ok: true };
  }
  if (b.acao === 'verificar') { await db(env, 'PATCH', 'depoimentos/aprovados/' + id, { verificado: b.verificado === true }); return { ok: true }; }
  if (b.acao === 'recusar') { await db(env, 'DELETE', 'depoimentos/pendentes/' + id); return { ok: true }; }
  if (b.acao === 'apagar') { await db(env, 'DELETE', 'depoimentos/aprovados/' + id); return { ok: true }; }
  if (b.acao !== 'listar') throw falha(400, 'ação inválida');
  const [p, a, comp] = await Promise.all([db(env, 'GET', 'depoimentos/pendentes'), db(env, 'GET', 'depoimentos/aprovados'), db(env, 'GET', 'compradores?shallow=true')]);
  const pend = await Promise.all(Object.entries(p || {}).map(async ([k, d]) => ({ id: k, ...d, comprou: !!(comp && d.email && comp[await hashEmail(d.email)]) })));
  return {
    pendentes: pend.sort((x, y) => y.ts - x.ts),
    aprovados: Object.entries(a || {}).map(([k, d]) => publicoDepo(k, d)).sort((x, y) => y.ts - x.ts),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  E-MAILS (Brevo) — sequência automática, campanhas do Admin, descadastro e Hotmart
//  Secrets: BREVO_API_KEY (Brevo → SMTP & API → Chaves de API)
//           HOTMART_HOTTOK (hottok do Hotmart, ou uma senha sua usada também na URL: /hotmart?k=<senha>)   [opcional]
//  Opcionais (Text): EMAIL_REMETENTE (padrão contato@preppersbr.com), EMAIL_NOME (padrão Julio Manna), EMAIL_LIMITE_DIA (padrão 280)
//
//  Modelos: emails/auto/<modelo>.html no site, com {{ params.NOME }} e {{ params.DESCADASTRO }}.
//  Automático (uma vez por hora, pelo gatilho Cron):
//    guia           2 dias depois do cadastro (só contas criadas depois que a automação foi ligada)
//    guia-lembrete  5 dias depois do e-mail do Guia, para quem não comprou
//    depoimento     7 dias depois da compra aprovada no Hotmart
//  Nunca envia para quem se descadastrou; a oferta do Guia não vai para quem já comprou.
//  Banco (só o Worker): emails/enviados/<hash>/<modelo>, emails/bloqueados/<hash>, emails/fila,
//                       emails/dia/<AAAA-MM-DD>, emails/estado, compradores/<hash>, segredos/emailChave
// ═══════════════════════════════════════════════════════════════════════════
const MODELOS_EMAIL = {
  'guia':          { assunto: n => n + ', se a luz cair hoje, sua família sabe o que fazer?', oferta: true },
  'guia-lembrete': { assunto: n => 'Se a água acabasse hoje, quantos dias vocês aguentariam?', oferta: true },
  'depoimento':    { assunto: n => n + ', o que você achou do guia?' },
  'planos':        { assunto: n => n + ', por R$ 9,90 você desbloqueia o Monitor Global e 5 cursos', soSentinela: true },
  'daily':         { assunto: n => 'Daily Preppers', lista: 'daily' },
  'daily-convite': { assunto: n => n + ', quer receber as 5 notícias que importam todo dia às 7h?', inscrever: true, naoInscritosDaily: true },
  'daily-confirmar': { assunto: n => 'Confirme sua inscrição no Daily Preppers', inscrever: true, lista: 'daily' },
};
const emailOk = e => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(e || ''));
const hojeBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
async function hashEmail(e) { return hex('email|' + String(e).trim().toLowerCase()); }
function primeiroNome(n) { const p = (String(n || '').trim().split(/\s+/)[0] || '').replace(/[^A-Za-zÀ-ÖØ-öø-ÿ'-]/g, ''); return p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : 'prepper'; }
function remetente(env) { return { email: env.EMAIL_REMETENTE || 'contato@preppersbr.com', name: env.EMAIL_NOME || 'Julio Manna' }; }

// chave das assinaturas dos links de descadastro (criada uma vez, guardada no banco)
let chaveEmail = null, chaveEmailP = null;
async function chaveDescadastro(env) {
  if (chaveEmail) return chaveEmail;
  if (!chaveEmailP) chaveEmailP = chaveDescadastroBuscar(env).catch(e => { chaveEmailP = null; throw e; });
  return chaveEmailP;
}
async function chaveDescadastroBuscar(env) {
  if (chaveEmail) return chaveEmail;
  let k = await db(env, 'GET', 'segredos/emailChave');
  if (!k) {
    const nova = b64u.enc(crypto.getRandomValues(new Uint8Array(32)));
    const r = await fetch(urlDb(env, 'segredos/emailChave'), { method: 'PUT', headers: { Authorization: 'Bearer ' + await tokenFirebase(env), 'Content-Type': 'application/json', 'if-match': 'null_etag' }, body: JSON.stringify(nova) });
    k = r.ok ? nova : await db(env, 'GET', 'segredos/emailChave');
  }
  chaveEmail = b64u.dec(k);
  return chaveEmail;
}
async function assinaEmail(env, email) { return b64u.enc((await hmac(await chaveDescadastro(env), txt('descadastro|' + email))).slice(0, 16)); }
async function linkDescadastro(env, email) {
  const e = b64u.encStr(email);
  return new URL(cfg(env, 'WORKER_URL') || 'https://preppers-pagamentos.preppersbr1.workers.dev').origin + '/descadastrar?e=' + e + '&t=' + await assinaEmail(env, email);
}

let modelosCache = {};
async function modeloHtml(env, nome) {
  if (modelosCache[nome] && Date.now() - modelosCache[nome].at < 600e3) return modelosCache[nome].html;
  let r = null;
  for (let i = 0; i < 2 && !(r && r.ok); i++) {   // o site pode estar terminando de publicar: tenta 2 vezes
    try { r = await fetch(cfg(env, 'SITE_URL') + '/emails/auto/' + nome + '.html?v=' + Math.floor(Date.now() / 60e3), { cf: { cacheTtl: 60 } }); } catch (e) { r = null; }
  }
  if (!r || !r.ok) throw falha(503, 'O modelo do e-mail "' + nome + '" ainda não está no site (' + (r ? r.status : 'sem resposta') + '). Se o site acabou de ser atualizado, espere 2 minutos e tente de novo.');
  const html = await r.text();
  modelosCache[nome] = { html, at: Date.now() };
  return html;
}
// envia um modelo para até 90 pessoas numa chamada só (cada uma com seu nome e link de descadastro)
function chaveBrevo(env) {
  const k = String(env.BREVO_API_KEY || '').trim().replace(/^["']|["']$/g, '');
  if (!k) throw falha(503, 'Falta a chave do Brevo (BREVO_API_KEY) no Worker da Cloudflare.');
  if (/^xsmtpsib-/.test(k)) throw falha(400, 'A BREVO_API_KEY na Cloudflare é a chave SMTP (xsmtpsib-...). Gere uma "Chave de API" no Brevo (começa com xkeysib-) e troque na Cloudflare.');
  return k;
}
async function brevoEnviar(env, modelo, alvos, tag, op) {
  op = op || {};
  const chave = chaveBrevo(env);
  const html = op.html || await modeloHtml(env, modelo), M = MODELOS_EMAIL[modelo];
  const versoes = await Promise.all(alvos.map(async a => {
    const params = { NOME: primeiroNome(a.n), DESCADASTRO: M.lista === 'daily' ? await linkDaily(env, a.e, 'sair') : await linkDescadastro(env, a.e) };
    if (M.inscrever) params.INSCREVER = await linkDaily(env, a.e, 'entrar', a.n);
    return { to: [{ email: a.e, name: a.n || undefined }], subject: op.assunto || M.assunto(primeiroNome(a.n)), params };
  }));
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', headers: { 'api-key': chave, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ sender: remetente(env), subject: M.assunto('Olá'), htmlContent: html, messageVersions: versoes, tags: [tag || modelo],
      headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    let dica = '';
    if (r.status === 401 && /key not found|invalid/i.test(j.message || '')) dica = ' → A chave BREVO_API_KEY na Cloudflare não é válida: gere uma nova "Chave de API" no Brevo (xkeysib-...) e cole de novo na Cloudflare.';
    else if (r.status === 401 && /ip/i.test(j.message || '')) dica = ' → O Brevo bloqueou o servidor por IP: em Brevo → Segurança → IPs autorizados, desative o bloqueio por IP.';
    else if (/sender/i.test(j.message || '')) dica = ' → O remetente ' + remetente(env).email + ' não está validado no Brevo (Remetentes, domínio, IPs → Remetentes) ou é outro e-mail: ajuste EMAIL_REMETENTE na Cloudflare.';
    throw falha(502, 'Brevo recusou o envio (' + r.status + '): ' + String(j.message || j.code || '').slice(0, 200) + dica);
  }
  return alvos.length;
}
async function contarDia(env, n) {
  const k = 'emails/dia/' + hojeBR(), atual = (await db(env, 'GET', k)) || 0;
  if (n) await db(env, 'PUT', k, atual + n);
  return atual + (n || 0);
}
const limiteDia = env => Number(env.EMAIL_LIMITE_DIA) > 0 ? Number(env.EMAIL_LIMITE_DIA) : 280;

// envia uma lista (já filtrada) respeitando o limite do dia; marca quem recebeu
async function enviarLote(env, modelo, alvos, max, tag) {
  const feitos = [];
  for (let i = 0; i < alvos.length && feitos.length < max; i += 90) {
    const parte = alvos.slice(i, Math.min(i + 90, i + max - feitos.length));
    await brevoEnviar(env, modelo, parte, tag);
    feitos.push(...parte);
  }
  if (feitos.length) {
    const agora = Date.now(), mud = {};
    feitos.forEach(a => { mud['emails/enviados/' + a.h + '/' + modelo] = agora; });
    await db(env, 'PATCH', '', mud);
    await contarDia(env, feitos.length);
  }
  return feitos.length;
}

// quem pode receber: e-mail válido, não se descadastrou, (oferta) não comprou, ainda não recebeu este modelo
async function dadosEmail(env) {
  const [membros, enviados, bloqueados, compradores, daily] = await Promise.all(['members', 'emails/enviados', 'emails/bloqueados', 'compradores', 'daily/inscritos?shallow=true'].map(p => db(env, 'GET', p)));
  return { membros: membros || {}, enviados: enviados || {}, bloqueados: bloqueados || {}, compradores: compradores || {}, daily: daily || {} };
}
async function alvosDeMembros(env, d, modelo, filtro) {
  const out = [], vistos = {};
  for (const [uid, m] of Object.entries(d.membros)) {
    const e = String((m && m.email) || '').trim().toLowerCase();
    if (!emailOk(e) || vistos[e] || m.emailMarketing === false) continue;
    vistos[e] = 1;
    const h = await hashEmail(e);
    if (d.bloqueados[h] || (d.enviados[h] || {})[modelo]) continue;
    if (MODELOS_EMAIL[modelo].oferta && d.compradores[h] && !d.compradores[h].reembolso) continue;
    if (MODELOS_EMAIL[modelo].soSentinela && nivelMembro(m) !== 'sentinela') continue;   // convite para assinar: só quem não paga
    if (MODELOS_EMAIL[modelo].naoInscritosDaily && d.daily[h]) continue;   // convite do Daily: só quem ainda não assina
    if (filtro && !filtro(m, h, uid)) continue;
    out.push({ e, n: m.name || '', h });
  }
  return out;
}
const nivelMembro = m => (m.level === 'operador' || m.level === 'comando') && Number(m.paidUntil) > Date.now() ? m.level : 'sentinela';

// ── rotina de hora em hora (gatilho Cron) ──────────────────────────────────
async function rodarEmails(env) {
  if (!env.BREVO_API_KEY) return { desligado: true };
  const estado = (await db(env, 'GET', 'emails/estado')) || {};
  if (!estado.inicio) estado.inicio = Date.now();   // contas antigas não entram na sequência (use a campanha do Admin)
  let livre = limiteDia(env) - await contarDia(env, 0), feitos = {};
  const d = await dadosEmail(env), agora = Date.now();
  try {
    // 1) pedido de depoimento: compradores com 7 dias
    if (livre > 0) {
      const alvos = [];
      for (const [h, c] of Object.entries(d.compradores)) {
        if (c.reembolso || !emailOk(c.email) || d.bloqueados[h] || (d.enviados[h] || {}).depoimento) continue;
        if (agora - (c.ts || agora) >= 7 * 864e5) alvos.push({ e: c.email, n: c.nome || '', h });
      }
      feitos.depoimento = await enviarLote(env, 'depoimento', alvos, livre); livre -= feitos.depoimento;
    }
    // 2) boas-vindas com a oferta do Guia: contas novas com 2 dias
    if (livre > 0) {
      const alvos = await alvosDeMembros(env, d, 'guia', m => (m.createdAt || 0) >= estado.inicio && agora - m.createdAt >= 2 * 864e5);
      feitos.guia = await enviarLote(env, 'guia', alvos, livre); livre -= feitos.guia;
    }
    // 3) campanhas na fila (botão do Admin)
    if (livre > 0) livre -= (feitos.fila = await entregarFilaEmail(env, d, livre));
    // 4) lembrete: 5 dias depois do e-mail do Guia, para quem não comprou
    if (livre > 0) {
      const alvos = await alvosDeMembros(env, d, 'guia-lembrete', (m, h) => (d.enviados[h] || {}).guia && agora - d.enviados[h].guia >= 5 * 864e5);
      feitos['guia-lembrete'] = await enviarLote(env, 'guia-lembrete', alvos, livre);
    }
    estado.erro = null;
  } catch (e) { estado.erro = e.publico || e.message; console.error('emails', e.message); }
  estado.ts = Date.now(); estado.ultimo = feitos;
  await db(env, 'PUT', 'emails/estado', estado);
  return feitos;
}
async function entregarFilaEmail(env, d, max) {
  const fila = (await db(env, 'GET', 'emails/fila')) || {};
  let total = 0;
  for (const [id, item] of Object.entries(fila)) {
    if (max - total <= 0) break;
    // confere de novo quem se descadastrou ou já recebeu enquanto esperava
    const alvos = (item.alvos || []).filter(a => !d.bloqueados[a.h] && !((d.enviados[a.h] || {})[item.modelo]));
    const n = await enviarLote(env, item.modelo, alvos, max - total, 'campanha-' + item.modelo);
    total += n;
    const resto = alvos.slice(n);
    await db(env, resto.length ? 'PATCH' : 'DELETE', 'emails/fila/' + id, resto.length ? { alvos: resto } : undefined);
  }
  return total;
}

// ── Admin: estado, teste e campanha ────────────────────────────────────────
async function adminEmail(req, env) {
  const { u, adm } = await quem(req, env);
  if (!adm) throw falha(403, 'Só o administrador.');
  // para o admin, qualquer erro inesperado aparece com o motivo (em vez de "Erro interno")
  try { return await adminEmailAcao(req, env, u); }
  catch (e) { if (e.publico) throw e; console.error('admin/email', e.stack || e.message); throw falha(500, 'Erro na parte de e-mails: ' + String(e.message || e).slice(0, 220)); }
}
async function adminEmailAcao(req, env, u) {
  const b = await corpoJson(req);
  if (b.acao === 'estado') {
    const [estado, fila, bloq, comp, dia] = await Promise.all(['emails/estado', 'emails/fila', 'emails/bloqueados?shallow=true', 'compradores', 'emails/dia/' + hojeBR()].map(p => db(env, 'GET', p)));
    const d = await dadosEmail(env);
    const publico = {};
    for (const p of ['', 'sentinela', 'operador', 'comando']) publico[p || 'todos'] = (await alvosDeMembros(env, d, 'guia', p ? m => nivelMembro(m) === p : null)).length;
    const publicoPlanos = (await alvosDeMembros(env, d, 'planos', null)).length;
    return { versao: VERSAO_WORKER, brevo: !!env.BREVO_API_KEY, hotmart: !!env.HOTMART_HOTTOK, remetente: remetente(env), limite: limiteDia(env), hoje: dia || 0,
      estado: estado || null, fila: Object.values(fila || {}).reduce((s, i) => s + (i.alvos || []).length, 0),
      descadastrados: Object.keys(bloq || {}).length, compradores: Object.keys(comp || {}).length, publicoGuia: publico, publicoPlanos,
      webhookHotmart: new URL(req.url).origin + '/hotmart' };
  }
  // diagnóstico da chave: mostra só o começo e o fim (nunca a chave inteira) e pergunta ao Brevo de quem é a conta
  if (b.acao === 'diagnostico') {
    const bruta = String(env.BREVO_API_KEY || ''), k = bruta.trim().replace(/^["']|["']$/g, '');
    const r = { existe: !!k, tamanho: k.length, comeco: k.slice(0, 12), fim: k.slice(-4), espacos: bruta !== k, tipo: /^xkeysib-/.test(k) ? 'API (certo)' : /^xsmtpsib-/.test(k) ? 'SMTP (errado)' : 'desconhecido', remetente: remetente(env) };
    if (!k) return r;
    const resp = await fetch('https://api.brevo.com/v3/account', { headers: { 'api-key': k, Accept: 'application/json' } });
    const j = await resp.json().catch(() => ({}));
    r.brevo = resp.status;
    if (resp.ok) { r.conta = { email: j.email || '', empresa: j.companyName || '', nome: [j.firstName, j.lastName].filter(Boolean).join(' ') }; }
    else r.mensagem = String(j.message || j.code || '').slice(0, 200);
    if (resp.ok) {
      const s = await fetch('https://api.brevo.com/v3/senders', { headers: { 'api-key': k, Accept: 'application/json' } });
      const sj = await s.json().catch(() => ({}));
      r.remetentes = (sj.senders || []).map(x => ({ email: x.email, nome: x.name, ativo: x.active !== false }));
    }
    return r;
  }
  if (b.acao === 'daily-estado') {
    const [conf, est, alvos, saiu, loja] = await Promise.all([db(env, 'GET', 'daily/config'), db(env, 'GET', 'daily/estado'), alvosDaily(env), db(env, 'GET', 'daily/saiu?shallow=true'), db(env, 'GET', 'daily/loja')]);
    return { loja: loja ? { produtos: (loja.lista || []).length, ts: loja.ts, fonte: loja.fonte, valida: Date.now() - loja.ts < LOJA_VALIDADE } : null, ativo: !(conf && conf.ativo === false), inscritos: alvos.length, membros: alvos.filter(a => a.membro).length, deFora: alvos.filter(a => !a.membro).length, cancelaram: Object.keys(saiu || {}).length, ultimo: est || null };
  }
  if (b.acao === 'daily-previa') {
    const n = await noticiasDoDia(env);
    return { assunto: assuntoDaily(n), noticias: n.map(x => ({ titulo: x.titulo, fonte: x.fonte, link: x.link, resumo: x.resumo, ts: x.ts })) };
  }
  if (b.acao === 'daily-teste') {
    const n = await noticiasDoDia(env);
    if (!n.length) throw falha(503, 'Não encontrei notícias agora: as fontes podem estar fora do ar.');
    const [modelo, loja] = await Promise.all([modeloHtml(env, 'daily'), produtosLoja(env)]);
    await brevoEnviar(env, 'daily', [{ e: u.email, n: b.nome || 'Julio', h: 'teste' }], 'teste', { html: htmlDaily(modelo, n, htmlLoja(loja)), assunto: assuntoDaily(n) });
    return { ok: true, para: u.email };
  }
  if (b.acao === 'loja-atualizar') {
    const lista = limparProdutosLoja(b.lista);
    if (lista.length < 2) throw falha(400, 'Lista de produtos da loja vazia ou inválida.');
    await db(env, 'PUT', 'daily/loja', { ts: Date.now(), fonte: 'admin', lista });
    return { ok: true, produtos: lista.length };
  }
  if (b.acao === 'daily-ativar') { await db(env, 'PUT', 'daily/config', { ativo: b.ativo !== false }); return { ok: true, ativo: b.ativo !== false }; }
  const modelo = String(b.modelo || '');
  if (!MODELOS_EMAIL[modelo] || MODELOS_EMAIL[modelo].lista === 'daily') throw falha(400, 'Modelo de e-mail inválido.');
  if (b.acao === 'teste') {
    await brevoEnviar(env, modelo, [{ e: u.email, n: b.nome || 'Julio', h: 'teste' }], 'teste');
    return { ok: true, para: u.email };
  }
  if (b.acao === 'campanha') {
    const p = ['sentinela', 'operador', 'comando'].includes(b.publico) ? b.publico : '';
    const d = await dadosEmail(env);
    const jaNaFila = {};
    Object.values((await db(env, 'GET', 'emails/fila')) || {}).forEach(i => { if (i.modelo === modelo) (i.alvos || []).forEach(a => { jaNaFila[a.h] = 1; }); });
    const alvos = (await alvosDeMembros(env, d, modelo, p ? m => nivelMembro(m) === p : null)).filter(a => !jaNaFila[a.h]);
    if (!alvos.length) return { alvos: 0, enviadosAgora: 0, restantes: 0 };
    const livre = Math.max(0, limiteDia(env) - await contarDia(env, 0));
    const agora = await enviarLote(env, modelo, alvos, livre, 'campanha-' + modelo);
    const resto = alvos.slice(agora);
    if (resto.length) await db(env, 'POST', 'emails/fila', { modelo, alvos: resto, criado: Date.now(), publico: p || 'todos' });
    return { alvos: alvos.length, enviadosAgora: agora, restantes: resto.length };
  }
  throw falha(400, 'ação inválida');
}

// ── descadastro (link do rodapé e botão "cancelar inscrição" do Gmail/Outlook) ──
function paginaSimples(titulo, texto) {
  return new Response('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + titulo + ' — PREPPERS BR</title></head>' +
    '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#050a08;color:#c8fce8;font-family:Arial,Helvetica,sans-serif;padding:20px;box-sizing:border-box">' +
    '<div style="max-width:440px;text-align:center;background:#0a1610;border:1px solid #1a3d2a;border-radius:8px;padding:30px 24px"><div style="font-size:40px">🛡️</div>' +
    '<h1 style="font-size:20px;letter-spacing:2px;color:#00ff88;margin:10px 0">' + titulo + '</h1><p style="font-size:16px;line-height:1.6;margin:0 0 20px">' + texto + '</p>' +
    '<a href="https://preppersbr.com" style="display:inline-block;padding:11px 18px;border:1px solid #00cc6a;border-radius:4px;color:#00ff88;text-decoration:none">VOLTAR AO SITE</a></div></body></html>',
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
async function descadastrar(req, env, url) {
  let email = '';
  try { email = new TextDecoder().decode(b64u.dec(url.searchParams.get('e') || '')).trim().toLowerCase(); } catch (e) {}
  const t = url.searchParams.get('t') || '';
  const certo = emailOk(email) ? await assinaEmail(env, email) : '';
  let dif = certo.length !== t.length || !certo ? 1 : 0;
  for (let i = 0; i < certo.length; i++) dif |= certo.charCodeAt(i) ^ t.charCodeAt(i);
  if (dif) return paginaSimples('LINK INVÁLIDO', 'Este link de descadastro não é válido. Se quiser sair da lista, responda qualquer e-mail nosso pedindo para sair.');
  const hd = await hashEmail(email);
  await db(env, 'PATCH', '', { ['emails/bloqueados/' + hd]: Date.now(), ['daily/inscritos/' + hd]: null, ['daily/saiu/' + hd]: Date.now() });
  if (req.method === 'POST') return new Response('ok', { status: 200 });
  return paginaSimples('DESCADASTRO FEITO', 'Pronto: <b>' + email.replace(/[<>&]/g, '') + '</b> não vai mais receber nossos e-mails de novidades. Sua conta no site continua normal.');
}

// ── Hotmart: compra aprovada → para a oferta do Guia e agenda o pedido de depoimento ──
// HOTMART_HOTTOK pode ser o hottok da conta (vem no cabeçalho X-HOTMART-HOTTOK) ou uma senha sua
// colocada no fim da URL do webhook: https://<worker>/hotmart?k=<a mesma senha>
function igualSeguro(a, b) { let d = a.length ^ b.length; for (let i = 0; i < b.length; i++) d |= b.charCodeAt(i) ^ (a.charCodeAt(i) || 0); return d === 0; }
async function hotmartWebhook(req, env) {
  const tk = String(env.HOTMART_HOTTOK || '').trim();
  if (tk.length < 8) throw falha(404, 'não encontrado');
  const veio = (req.headers.get('X-HOTMART-HOTTOK') || '').trim(), naUrl = (new URL(req.url).searchParams.get('k') || '').trim();
  if (!(veio && igualSeguro(veio, tk)) && !(naUrl && igualSeguro(naUrl, tk))) throw falha(401, 'hottok inválido');
  const b = await corpoJson(req), dados = b.data || {}, ev = String(b.event || '');
  const email = String((dados.buyer && dados.buyer.email) || '').trim().toLowerCase();
  if (!emailOk(email)) return { ignorado: 'sem e-mail' };
  const h = await hashEmail(email), atual = (await db(env, 'GET', 'compradores/' + h)) || {};
  if (/^PURCHASE_(APPROVED|COMPLETE)$/.test(ev)) {
    await db(env, 'PATCH', 'compradores/' + h, { email, nome: limpaTxt(dados.buyer.name, 60), ts: atual.ts || Date.now(), produto: limpaTxt(dados.product && dados.product.name, 80), reembolso: null });
    return { ok: true };
  }
  if (/^PURCHASE_(REFUNDED|CHARGEBACK|CANCELED|PROTEST)$/.test(ev)) {
    if (atual.email) await db(env, 'PATCH', 'compradores/' + h, { reembolso: Date.now() });
    return { ok: true };
  }
  return { ignorado: ev || 'evento desconhecido' };
}

// ═══════════════════════════════════════════════════════════════════════════
//  DAILY PREPPERS — as 5 notícias do dia que importam para quem se prepara
//  Todo dia às 7h02 (Brasília) para quem se inscreveu (7h32 tenta de novo se não saiu). Fontes: G1, BBC Brasil, Agência Brasil,
//  CNN Brasil e Google Notícias (busca por desastres, clima, energia, água, saúde, segurança e crise).
//  Banco: daily/inscritos/<hash> {email,nome,ts}, daily/config {ativo}, daily/enviado/<AAAA-MM-DD>
// ═══════════════════════════════════════════════════════════════════════════
const FONTES_DAILY = [
  { nome: 'Google Notícias', url: 'https://news.google.com/rss/search?q=' + encodeURIComponent('(enchente OR alagamento OR temporal OR deslizamento OR "defesa civil" OR terremoto OR apagão OR "falta de água" OR racionamento OR seca OR queimada OR "onda de calor" OR ciclone OR epidemia OR surto OR desabastecimento OR ciberataque) when:1d') + '&hl=pt-BR&gl=BR&ceid=BR:pt-419', busca: true },
  { nome: 'g1', url: 'https://g1.globo.com/rss/g1/' },
  { nome: 'BBC Brasil', url: 'https://feeds.bbci.co.uk/portuguese/rss.xml' },
  { nome: 'Agência Brasil', url: 'https://agenciabrasil.ebc.com.br/rss/ultimasnoticias/feed.xml' },
  { nome: 'CNN Brasil', url: 'https://www.cnnbrasil.com.br/feed/' },
];
// peso de cada assunto para quem se prepara (título vale o dobro do resumo)
const TEMAS_DAILY = [
  [8, /enchente|alagament|inunda|transbord|deslizament|soterr|desabrig|desalojad/],
  [8, /terremot|sismo|tremor de terra|tsunami|erup[cç][aã]o|vulc[aã]o/],
  [7, /defesa civil|alerta (vermelho|laranja|m[aá]ximo)|estado de (emerg[eê]ncia|calamidade)|evacua/],
  [7, /temporal|tempestade|vendaval|granizo|ciclone|furac[aã]o|tornado|chuva (forte|intensa|extrema)|onda de calor|calor extremo|frio extremo|geada|nevasca/],
  [7, /apag[aã]o|falta de (energia|luz)|sem energia|blecaute|queda de energia|crise energ/],
  [7, /falta d.[aá]gua|racionament|seca|estiagem|crise h[ií]drica|abastecimento de [aá]gua/],
  [6, /inc[eê]ndio|queimad|fuma[cç]a/],
  [6, /epidemia|pandemia|surto|dengue|chikungunya|febre amarela|gripe avi|vacina[cç][aã]o em massa|emerg[eê]ncia sanit/],
  [6, /desabastec|escassez|falta de (combust[ií]vel|alimento|rem[eé]dio|medicamento)|greve dos caminhoneiros|bloqueio de estrada/],
  [5, /guerra|m[ií]ssil|m[ií]sseis|ataque a[eé]reo|bombardeio|invas[aã]o|conflito armado|nuclear|otan|tropas/],
  [5, /ciberataque|ataque hacker|ransomware|vazamento de dados|pane (de|no) sistema|fora do ar/],
  [4, /tempestade solar|erup[cç][aã]o solar|geomagn/],
  [4, /infla[cç][aã]o|alta (do|dos) pre[cç]o|pre[cç]o (do|da|dos) (alimento|combust[ií]vel|gasolina|diesel|g[aá]s|energia|luz)|d[oó]lar dispara|crise econ[oô]mica|recess[aã]o/],
  [3, /seguran[cç]a p[uú]blica|onda de (roubos|viol[eê]ncia)|toque de recolher|crime organizado/],
  [2, /clima|chuva|calor|frio|meteorolog|inmet|previs[aã]o do tempo/],
];
// assuntos agrupados para dar variedade (no máximo 2 notícias por grupo)
const GRUPO_TEMA = ['clima', 'terremoto', 'clima', 'clima', 'energia', 'agua', 'fogo', 'saude', 'abastecimento', 'guerra', 'ciber', 'sol', 'economia', 'seguranca', 'clima'];
const IGNORAR_DAILY = new RegExp([
  'futebol|campeonato|brasileir[aã]o|libertadores|copa do (brasil|mundo)|sele[cç][aã]o brasileira|\\bgol\\b|partida|t[eé]cnico do|escala[cç][aã]o',
  'gr[eê]mio|corinthians|flamengo|palmeiras|s[aã]o paulo fc|vasco|santos fc|internacional|cruzeiro|atl[eé]tico-mg|botafogo|fluminense|bahia|fortaleza ec',
  'novela|bbb|reality|celebridade|famos[oa]|\\bshow\\b|\\bfilme\\b|\\bs[eé]rie\\b|hor[oó]scopo|loteria|mega-sena|receita de|assista|ao vivo|telejornal',
  'hist[oó]ria d[aoe]|guerra dos farrapos|segunda guerra|primeira guerra|h[aá] \\d+ anos|anivers[aá]rio de|tombamento|museu|em \\d{4}\\b(?!.*(2025|2026|2027))',
].join('|'));
function decodificaXml(t) {
  return String(t || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
function lerRss(xml, fonte) {
  const itens = [];
  for (const bloco of String(xml).match(/<item[\s>][\s\S]*?<\/item>/g) || []) {
    const tag = n => { const m = bloco.match(new RegExp('<' + n + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + n + '>')); return m ? m[1] : ''; };
    let titulo = decodificaXml(tag('title')), origem = fonte.nome;
    const link = decodificaXml(tag('link')), ts = Date.parse(decodificaXml(tag('pubDate'))) || 0;
    if (fonte.busca) {   // Google Notícias: "Título - Nome do site"
      const m = titulo.match(/^(.*\S)\s+-\s+([^-]{2,60})$/); if (m) { titulo = m[1]; origem = m[2]; }
    }
    let resumo = decodificaXml(tag('atom:subtitle') || tag('description'));
    if (fonte.busca || resumo.toLowerCase().startsWith(titulo.toLowerCase().slice(0, 40))) resumo = '';   // Google repete o título no resumo
    if (resumo.length > 220) resumo = resumo.slice(0, 217).replace(/\s+\S*$/, '') + '…';
    if (titulo && /^https?:\/\//.test(link)) itens.push({ titulo, link, resumo: resumo === titulo ? '' : resumo, ts, fonte: origem });
  }
  return itens;
}
const semAcento = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const GRANDES_DAILY = /^(g1|bbc|ag[eê]ncia brasil|cnn|folha|estad[aã]o|o globo|uol|veja|exame|valor|metr[oó]poles|poder360|r7|band|sbt|record|terra|ig|correio braziliense|gazeta do povo|zero hora|gzh|estado de minas|jornal nacional|globonews|jovem pan|reuters|ap|afp|dw|rfi|el pa[ií]s|euronews)/i;
function pontuarNoticia(n, agora) {
  const t = n.titulo.toLowerCase(), r = n.resumo.toLowerCase();
  if (IGNORAR_DAILY.test(t)) return { p: 0 };
  let p = 0, tema = -1, melhor = 0;
  TEMAS_DAILY.forEach(([peso, re], i) => {
    const v = re.test(t) ? peso * 2 : re.test(r) ? peso : 0;
    p += v; if (v > melhor) { melhor = v; tema = i; }
  });
  if (!p) return { p: 0 };
  const horas = n.ts ? (agora - n.ts) / 3600e3 : 12;
  if (horas > 30) return { p: 0 };
  const alcance = GRANDES_DAILY.test(n.fonte) ? 1.3 : 0.75;   // portal nacional pesa mais que site local
  return { p: p * alcance * (horas < 6 ? 1.25 : horas < 14 ? 1 : 0.8), tema: GRUPO_TEMA[tema] || 'outro' };
}
// escolhe as 5: mais relevantes, sem notícia repetida (mesmo assunto em sites diferentes) e no máximo 2 por site
function escolherNoticias(itens, agora, qtd) {
  const pal = s => new Set(semAcento(s).replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(w => w.length > 3));
  const parecida = (a, b) => { const A = pal(a), B = pal(b); let c = 0; A.forEach(w => { if (B.has(w)) c++; }); return c / Math.max(1, Math.min(A.size, B.size)) >= 0.5; };
  const lista = itens.map(n => ({ ...n, ...pontuarNoticia(n, agora) })).filter(n => n.p > 0).sort((a, b) => b.p - a.p || b.ts - a.ts);
  const out = [], porFonte = {}, porTema = {};
  // 1ª passada: variedade (até 2 por assunto) só entre notícias relevantes; 2ª: completa com as relevantes;
  // 3ª: só se ainda faltar, aceita as mais fracas. Até 3 por site (o g1 reúne muitos jornais regionais).
  const minimo = Math.max(15, (lista[0] ? lista[0].p : 0) * 0.3);
  for (const [limiteTema, corte] of [[2, minimo], [99, minimo], [99, 0]]) {
    for (const n of lista) {
      if (out.length >= (qtd || 5)) break;
      const f = n.fonte.toLowerCase();
      if (n.p < corte || out.includes(n) || (porFonte[f] || 0) >= 3 || (porTema[n.tema] || 0) >= limiteTema || out.some(o => parecida(o.titulo, n.titulo))) continue;
      porFonte[f] = (porFonte[f] || 0) + 1; porTema[n.tema] = (porTema[n.tema] || 0) + 1; out.push(n);
    }
  }
  return out.sort((a, b) => b.p - a.p);
}

// ── inscrições ─────────────────────────────────────────────────────────────
async function linkDaily(env, email, acao, nome) {
  const assin = b64u.enc((await hmac(await chaveDescadastro(env), txt('daily|' + acao + '|' + email))).slice(0, 16));
  return 'https://preppers-pagamentos.preppersbr1.workers.dev/daily/' + acao + '?e=' + b64u.encStr(email) + '&t=' + assin + (nome ? '&n=' + encodeURIComponent(String(nome).slice(0, 40)) : '');
}
async function confereLinkDaily(env, url, acao) {
  let email = '';
  try { email = new TextDecoder().decode(b64u.dec(url.searchParams.get('e') || '')).trim().toLowerCase(); } catch (e) {}
  if (!emailOk(email)) return '';
  const certo = b64u.enc((await hmac(await chaveDescadastro(env), txt('daily|' + acao + '|' + email))).slice(0, 16));
  return igualSeguro(url.searchParams.get('t') || '', certo) ? email : '';
}
// Quem recebe: TODOS os membros com e-mail + quem se inscreveu pelo site (daily/inscritos),
// menos quem cancelou o Daily (daily/saiu) ou se descadastrou de tudo (emails/bloqueados).
async function alvosDaily(env) {
  const [membros, inscritos, saiu, bloq] = await Promise.all(['members', 'daily/inscritos', 'daily/saiu?shallow=true', 'emails/bloqueados'].map(p => db(env, 'GET', p)));
  const ins = inscritos || {}, out = [], vistos = {};
  const add = async (email, nome, membro, semMarketing) => {
    const e = String(email || '').trim().toLowerCase();
    if (!emailOk(e) || vistos[e]) return;
    vistos[e] = 1;
    const h = await hashEmail(e);
    if (recebeDaily(h, ins, saiu || {}, bloq || {}, semMarketing)) out.push({ e, n: nome || '', h, membro });
  };
  for (const m of Object.values(membros || {})) if (m) await add(m.email, m.name, true, m.emailMarketing === false);
  for (const x of Object.values(inscritos || {})) if (x) await add(x.email, x.nome, false);
  return out;
}
// pediu o Daily depois de se descadastrar de tudo (ou de desligar o marketing) → recebe só o Daily
function recebeDaily(h, ins, saiu, bloq, semMarketing) {
  if (saiu[h]) return false;
  const pediu = ins[h] && Number(ins[h].ts) || 0;
  if (bloq[h] && !(pediu > Number(bloq[h]))) return false;
  if (semMarketing && !pediu) return false;
  return true;
}
async function sairDaily(env, email) {
  const h = await hashEmail(email);
  await db(env, 'PATCH', '', { ['daily/saiu/' + h]: Date.now(), ['daily/inscritos/' + h]: null });
}
async function inscreverDaily(env, email, nome, origem) {
  const h = await hashEmail(email), [atual, saiu] = await Promise.all([db(env, 'GET', 'daily/inscritos/' + h), db(env, 'GET', 'daily/saiu/' + h)]);
  await db(env, 'PUT', 'daily/inscritos/' + h, { email, nome: limpaTxt(nome || (atual && atual.nome) || '', 60), ts: Date.now(), origem: (atual && atual.origem) || origem });
  if (saiu) await db(env, 'DELETE', 'daily/saiu/' + h);
  return !atual || !!saiu;
}
async function dailyInscrever(req, env) {
  // logado: inscreve direto com o e-mail da conta
  if (/^Bearer .+/.test(req.headers.get('Authorization') || '')) {
    const u = await usuario(req, env);
    if (!emailOk(u.email)) throw falha(400, 'Sua conta não tem e-mail.');
    const m = (await db(env, 'GET', 'members/' + u.uid)) || {};
    await inscreverDaily(env, u.email.toLowerCase(), m.name || '', 'membro');
    return { ok: true, inscrito: true };
  }
  // sem login: manda um e-mail de confirmação (ninguém inscreve o e-mail de outra pessoa)
  const b = await corpoJson(req);
  if (b.site || !(Number(b.tempo) >= 2500)) return { ok: true, confirmar: true };   // robô
  const email = limpaTxt(b.email, 120).toLowerCase(), nome = limpaTxt(b.nome, 40);
  if (!emailOk(email)) throw falha(400, 'Digite um e-mail válido.');
  { const hi = await hashEmail(email); const [ja, saiu] = await Promise.all([db(env, 'GET', 'daily/inscritos/' + hi), db(env, 'GET', 'daily/saiu/' + hi)]); if (ja && !saiu) return { ok: true, jaInscrito: true }; }
  const ipH = await hex('daily|' + (req.headers.get('CF-Connecting-IP') || 'sem-ip'));
  const envios = ((await db(env, 'GET', 'daily/ip/' + ipH)) || []).filter(t => Date.now() - t < 864e5);
  if (envios.length >= 5) throw falha(429, 'Muitas inscrições hoje a partir desta conexão. Tente amanhã.');
  envios.push(Date.now()); await db(env, 'PUT', 'daily/ip/' + ipH, envios);
  await brevoEnviar(env, 'daily-confirmar', [{ e: email, n: nome, h: 'confirmacao' }], 'daily-confirmar');
  await contarDia(env, 1);
  return { ok: true, confirmar: true };
}
async function dailyLink(req, env, url, acao) {
  const email = await confereLinkDaily(env, url, acao);
  if (!email) return paginaSimples('LINK INVÁLIDO', 'Este link não é válido ou foi copiado pela metade. Tente de novo pelo site preppersbr.com.');
  if (acao === 'entrar') {
    await inscreverDaily(env, email, url.searchParams.get('n') || '', 'link');
    return paginaSimples('INSCRIÇÃO CONFIRMADA', '📰 Pronto! Você vai receber o <b>Daily Preppers</b> todo dia às 7h com as 5 notícias que importam para quem se prepara.');
  }
  await sairDaily(env, email);
  if (req.method === 'POST') return new Response('ok');
  return paginaSimples('DAILY PREPPERS CANCELADO', 'Você não vai mais receber o Daily Preppers. Pode voltar quando quiser pela página Membros do site.');
}
async function dailyConta(req, env, acao) {
  const u = await usuario(req, env), email = String(u.email || '').toLowerCase();
  if (!emailOk(email)) throw falha(400, 'Sua conta não tem e-mail.');
  const h = await hashEmail(email);
  if (acao === 'cancelar') await sairDaily(env, email);
  // membro logado recebe por padrão, a não ser que tenha cancelado
  const [saiu, bloq, ins, m, conf] = await Promise.all(['daily/saiu/' + h, 'emails/bloqueados/' + h, 'daily/inscritos/' + h, 'members/' + u.uid, 'daily/config'].map(p => db(env, 'GET', p)));
  return { inscrito: recebeDaily(h, { [h]: ins }, { [h]: saiu }, { [h]: bloq }, !!(m && m.emailMarketing === false)), ativo: !(conf && conf.ativo === false), email };
}

// ── montar e enviar ────────────────────────────────────────────────────────
async function noticiasDoDia(env) {
  const res = await Promise.all(FONTES_DAILY.map(f => fetch(f.url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PreppersBR-Daily/1.0)' }, cf: { cacheTtl: 600 } })
    .then(r => r.ok ? r.text() : '').then(x => lerRss(x, f)).catch(() => [])));
  return escolherNoticias([].concat(...res), Date.now(), 5);
}
const escHtml = t => String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Vitrine da loja Outlanders no Daily (igual à do site): produtos publicados, disponíveis e com foto, sorteados
const LOJA_OUTLANDERS = 'https://outlandersadventure.com';
// A loja (Shopify) bloqueia acesso de servidores ("Verifying your connection"). Por isso:
//  1) tenta direto; 2) se falhar, usa a última lista salva em daily/loja, que o navegador do admin
//     atualiza sozinho ao abrir o Admin (o navegador passa na verificação da loja).
const LOJA_VALIDADE = 10 * 864e5;
function limparProdutosLoja(lista) {
  const out = [];
  for (const p of (Array.isArray(lista) ? lista : []).slice(0, 250)) {
    if (!p || typeof p !== 'object') continue;
    const h = String(p.h || ''), t = String(p.t || '').slice(0, 150), img = String(p.img || ''), preco = Number(p.preco), de = Number(p.de) || 0;
    if (!/^[a-z0-9][a-z0-9_-]{0,150}$/.test(h) || !t.trim() || !(preco > 0 && preco < 1e5) || !(de >= 0 && de < 1e5)) continue;
    if (!/^https:\/\/(cdn\.shopify\.com|outlandersadventure\.com\/cdn)\/[^\s"'<>]+$/.test(img)) continue;
    out.push({ h, t, img, preco, de: de > preco ? de : 0, varias: !!p.varias });
  }
  return out;
}
async function produtosLoja(env, qtd = 4) {
  let lista = [];
  try {
    const r = await fetch(LOJA_OUTLANDERS + '/products.json?limit=250', { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PreppersBR-Daily/1.0)' }, cf: { cacheTtl: 1800 } });
    if (r.ok && /json/.test(r.headers.get('content-type') || '')) {
      for (const p of ((await r.json()).products || [])) {
        const vs = (p.variants || []).filter(v => v.available && Number(v.price) > 0).sort((a, b) => Number(a.price) - Number(b.price));
        const foto = p.images && p.images[0] && p.images[0].src;
        if (!vs.length || !foto || !p.handle) continue;
        const v = vs[0];
        lista.push({ h: p.handle, t: String(p.title || ''), img: foto, preco: Number(v.price), de: Number(v.compare_at_price) || 0, varias: Number(vs[vs.length - 1].price) > Number(v.price) });
      }
      lista = limparProdutosLoja(lista);
      if (lista.length) await db(env, 'PUT', 'daily/loja', { ts: Date.now(), fonte: 'worker', lista });
    }
  } catch (e) { console.error('loja', e.message); }
  if (!lista.length) {
    const salvo = await db(env, 'GET', 'daily/loja').catch(() => null);
    if (salvo && Date.now() - salvo.ts < LOJA_VALIDADE) lista = limparProdutosLoja(salvo.lista);
  }
  for (let i = lista.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [lista[i], lista[j]] = [lista[j], lista[i]]; }
  return lista.slice(0, qtd);
}
const realBR = v => 'R$&nbsp;' + Number(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
function htmlLoja(produtos) {
  if (produtos.length < 2) return '';
  const utm = 'utm_source=preppersbr&utm_medium=email&utm_campaign=daily';
  const ps = produtos.slice(0, produtos.length >= 4 ? 4 : 2);
  const cartao = p => {
    const off = p.de ? Math.round((1 - p.preco / p.de) * 100) : 0, url = escHtml(LOJA_OUTLANDERS + '/products/' + encodeURIComponent(p.h) + '?' + utm);
    return '<td width="50%" valign="top" style="width:50%;padding:5px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#050a08;border:1px solid #1a3d2a;border-radius:6px;">' +
      '<tr><td bgcolor="#f4f4f2" align="center" style="background:#f4f4f2;border-radius:6px 6px 0 0;padding:0;">' +
      '<a href="' + url + '" target="_blank"><img src="' + escHtml(p.img + (p.img.includes('?') ? '&' : '?') + 'width=400&height=400&pad_color=f4f4f2') + '" width="250" height="250" alt="' + escHtml(p.t) + '" style="display:block;width:100%;max-width:250px;height:auto;border:0;"></a></td></tr>' +
      '<tr><td style="padding:10px 10px 12px;font-family:Arial,Helvetica,sans-serif;">' +
      '<a href="' + url + '" target="_blank" style="display:block;font-size:14px;font-weight:bold;line-height:1.3;color:#e8fff4;text-decoration:none;">' + escHtml(p.t.length > 60 ? p.t.slice(0, 57).replace(/\s+\S*$/, '') + '…' : p.t) + '</a>' +
      '<div style="margin:6px 0 9px;font-size:16px;font-weight:bold;color:#00ff88;">' + (p.de ? '<s style="font-size:12px;color:#8fc4a9;font-weight:normal;">' + realBR(p.de) + '</s> ' : '') + (p.varias ? '<span style="font-size:11px;color:#8fc4a9;font-weight:normal;">a partir de </span>' : '') + realBR(p.preco) + (off >= 5 ? ' <span style="font-size:11px;background:#ff3333;color:#fff;padding:1px 5px;border-radius:3px;">-' + off + '%</span>' : '') + '</div>' +
      '<a href="' + url + '" target="_blank" style="display:block;text-align:center;background:#ffb300;color:#000000;font-size:12px;font-weight:bold;letter-spacing:1px;padding:8px 4px;border-radius:4px;text-decoration:none;">VER PRODUTO ▸</a>' +
      '</td></tr></table></td>';
  };
  let linhas = '';
  for (let i = 0; i < ps.length; i += 2) linhas += '<tr>' + cartao(ps[i]) + cartao(ps[i + 1]) + '</tr>';
  return '<tr><td style="padding:16px 0 0;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0a1610" style="background:#0a1610;border:1px solid #1a3d2a;border-radius:8px;">' +
    '<tr><td style="padding:16px 13px 6px 18px;font-family:Arial,Helvetica,sans-serif;">' +
    '<div style="font-family:\'Courier New\',monospace;font-size:10px;letter-spacing:2px;color:#4a7a60;">PARCEIRO OFICIAL · ANÚNCIO</div>' +
    '<div style="font-size:16px;font-weight:bold;letter-spacing:2px;color:#ffb300;margin-top:3px;">🏕️ LOJA OUTLANDERS ADVENTURE</div>' +
    '<div style="font-size:14px;color:#8fc4a9;margin-top:2px;">Equipamentos testados em campo para a sua preparação</div></td></tr>' +
    '<tr><td style="padding:6px 8px 4px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' + linhas + '</table></td></tr>' +
    '<tr><td align="center" style="padding:6px 18px 16px;"><a href="' + escHtml(LOJA_OUTLANDERS + '/?' + utm) + '" target="_blank" style="font-family:\'Courier New\',monospace;font-size:13px;letter-spacing:1.5px;color:#ffb300;text-decoration:none;border:1px solid #7a5a10;padding:8px 14px;border-radius:4px;">VER A LOJA COMPLETA ▸</a></td></tr>' +
    '</table></td></tr>';
}
function htmlDaily(modelo, noticias, loja = '') {
  const data = new Date(Date.now() - 3 * 3600e3).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', timeZone: 'UTC' }).toUpperCase();
  const blocos = noticias.map((n, i) => {
    const h = n.ts ? Math.max(1, Math.round((Date.now() - n.ts) / 3600e3)) : null;
    return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;background:#050a08;border:1px solid #1a3d2a;border-left:3px solid ' + (i === 0 ? '#ffb300' : '#00ff88') + ';border-radius:6px;">' +
      '<tr><td style="padding:14px 16px;font-family:Arial,Helvetica,sans-serif;">' +
      '<div style="font-family:\'Courier New\',monospace;font-size:11px;letter-spacing:1px;color:#4a7a60;margin-bottom:4px;">' + (i + 1) + ' · ' + escHtml(n.fonte.toUpperCase()) + (h ? ' · há ' + h + ' h' : '') + '</div>' +
      '<a href="' + escHtml(n.link) + '" target="_blank" style="font-size:17px;font-weight:bold;line-height:1.35;color:#ffffff;text-decoration:none;">' + escHtml(n.titulo) + '</a>' +
      (n.resumo ? '<div style="font-size:14.5px;line-height:1.5;color:#a9dcc4;margin-top:6px;">' + escHtml(n.resumo) + '</div>' : '') +
      '<div style="margin-top:8px;"><a href="' + escHtml(n.link) + '" target="_blank" style="font-size:13px;color:#00ff88;text-decoration:none;">Ler a notícia ▸</a></div>' +
      '</td></tr></table>';
  }).join('');
  // troca todas as ocorrências (e nunca usa "$" especial do replace: o texto das notícias vai como função)
  // a vitrine fica num comentário no modelo: um Worker antigo simplesmente a apaga junto com os comentários
  return modelo.replace(/<!--%%LOJA%%-->/g, () => loja).replace(/<!--[\s\S]*?-->/g, '').replace(/%%DATA%%/g, () => data).replace(/%%NOTICIAS%%/g, () => blocos)
    .replace(/%%PREVIA%%/g, () => escHtml(noticias.map(n => n.titulo).join(' · ').slice(0, 140)));
}
function assuntoDaily(noticias) {
  const t = noticias[0] ? noticias[0].titulo : 'as notícias do dia';
  return '📰 Daily Preppers: ' + (t.length > 70 ? t.slice(0, 67).replace(/\s+\S*$/, '') + '…' : t);
}
async function rodarDaily(env, forcar) {
  if (!env.BREVO_API_KEY) return { desligado: true };
  const hoje = hojeBR();
  const [conf, feito] = await Promise.all([db(env, 'GET', 'daily/config'), db(env, 'GET', 'daily/enviado/' + hoje)]);
  if (!forcar && ((conf && conf.ativo === false) || feito)) return { pulou: true };
  const estado = { ts: Date.now() };
  try {
    const noticias = await noticiasDoDia(env);
    if (noticias.length < 3) throw new Error('poucas notícias relevantes hoje (' + noticias.length + '): as fontes podem estar fora do ar');
    const [modelo, loja] = await Promise.all([modeloHtml(env, 'daily'), produtosLoja(env)]);
    const html = htmlDaily(modelo, noticias, htmlLoja(loja)), assunto = assuntoDaily(noticias);
    const alvos = await alvosDaily(env);
    const livre = Math.max(0, limiteDia(env) - await contarDia(env, 0));
    let enviados = 0;
    for (let i = 0; i < alvos.length && enviados < livre; i += 90) {
      const parte = alvos.slice(i, Math.min(i + 90, i + livre - enviados));
      await brevoEnviar(env, 'daily', parte, 'daily', { html, assunto });
      enviados += parte.length;
    }
    if (enviados) await contarDia(env, enviados);
    Object.assign(estado, { enviados, inscritos: alvos.length, vitrine: loja.length, assunto, noticias: noticias.map(n => ({ titulo: n.titulo, fonte: n.fonte, link: n.link })) });
    await db(env, 'PUT', 'daily/enviado/' + hoje, estado);
  } catch (e) { estado.erro = e.publico || e.message; console.error('daily', e.message); }
  await db(env, 'PUT', 'daily/estado', estado);
  return estado;
}
