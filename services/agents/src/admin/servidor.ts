// API da redação (roda na rig). O painel estático em cnbmobile.com/admin/ fala com ela
// pelo Tailscale Funnel: https://rig1660s.tail4a859f.ts.net/cnb-admin/...
//   node services/agents/src/admin/servidor.ts      (systemd: cnbnews-admin.service)
// Segurança: só escuta em 127.0.0.1; toda rota (menos /api/saude) exige o ADMIN_TOKEN do .env
// (Authorization: Bearer ...), comparado em tempo constante; 8 erros de senha em 15 min
// bloqueiam o IP por 15 min. A fila nunca vai pro git (o repositório é público).
import { execFile } from 'node:child_process';
import { timingSafeEqual, createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import dotenv from 'dotenv';
import { CANAL_LIVE_PADRAO, criarVigiaAoVivo } from './aovivo.ts';
import { lerItem, listarFila, moverParaSite, recusar, type Raizes } from './fila.ts';
import { dispararAlerta, listarUrgentes, registrarDecisao } from './urgentes.ts';
import { decidirReel, listarReels } from './reels.ts';
import { audiencia } from './audiencia.ts';
import { painel } from './painel.ts';
import { cadastrar, decidir as decidirFotografo, MAX_BYTES, porToken, receberFoto, removerFoto, resumo as resumoFotografos } from './fotografos.ts';
import { decidir as decidirMelhoria, melhorias, type Acao } from './melhorias.ts';

const run = promisify(execFile);
const AGENTS = resolve(import.meta.dirname, '..', '..');
const REPO = resolve(AGENTS, '..', '..');
dotenv.config({ path: join(AGENTS, '.env'), quiet: true });

const PORTA = Number(process.env.ADMIN_PORT) || 8790;
const PREFIXO = '/cnb-admin';
const ORIGENS = new Set([
  'https://cnbmobile.com.br',
  'https://www.cnbmobile.com.br',
  'https://cnbmobile.com',
  'https://www.cnbmobile.com',
  ...(process.env.ADMIN_ORIGENS_EXTRA ?? '').split(',').filter(Boolean),
]);

export function tokenConfere(recebido: string, esperado: string): boolean {
  if (!esperado || !recebido) return false;
  // hash dos dois lados: mesmo tamanho, comparação em tempo constante
  const a = createHash('sha256').update(recebido).digest();
  const b = createHash('sha256').update(esperado).digest();
  return timingSafeEqual(a, b);
}

const falhas = new Map<string, { n: number; desde: number }>();
const JANELA = 15 * 60_000;
const MAX_FALHAS = 8;

function bloqueado(ip: string, agora: number): boolean {
  const f = falhas.get(ip);
  if (!f || agora - f.desde > JANELA) return false;
  return f.n >= MAX_FALHAS;
}
function registrarFalha(ip: string, agora: number) {
  const f = falhas.get(ip);
  if (!f || agora - f.desde > JANELA) falhas.set(ip, { n: 1, desde: agora });
  else f.n++;
}

// Git em fila única: os robôs também usam este checkout; se o index.lock estiver preso, tenta de novo.
let gitFila: Promise<unknown> = Promise.resolve();
function comGit<T>(fn: () => Promise<T>): Promise<T> {
  const p = gitFila.then(fn, fn);
  gitFila = p.catch(() => undefined);
  return p;
}
const git = async (...args: string[]) => (await run('git', args, { cwd: REPO, timeout: 90_000 })).stdout.trim();

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Commit na hora (dentro da fila do git); o push vai depois, sem segurar a resposta do painel
// (o proxy da Vercel tem limite de tempo). Lote = UM commit e UM push = um deploy só.
async function commitar(caminhos: string[], msg: string): Promise<void> {
  const rels = caminhos.map((c) => relative(REPO, c).split('\\').join('/'));
  let ultimo: unknown;
  for (let i = 1; i <= 3; i++) {
    try {
      await git('add', '--', ...rels);
      // (se o robô de cidades já commitou junto no "git add content/", não há nada staged)
      if (await git('diff', '--cached', '--name-only', '--', ...rels)) await git('commit', '-m', msg, '--', ...rels);
      return;
    } catch (e) {
      ultimo = e; // index.lock de um robô: tenta de novo
      await espera(3000 * i);
    }
  }
  throw ultimo instanceof Error ? ultimo : new Error(String(ultimo));
}

function empurrarDepois(): void {
  void comGit(async () => {
    for (let i = 1; i <= 3; i++) {
      try {
        await git('fetch', '-q', 'origin');
        if ((await git('rev-list', '--count', 'origin/main..HEAD')) === '0') return;
        await git('pull', '--rebase', '--autostash', 'origin', 'main');
        await git('push', 'origin', 'HEAD:main');
        console.log('[admin] push feito: a Vercel publica em ~1 min');
        return;
      } catch (e) {
        console.log(`[admin] push falhou (tentativa ${i}): ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
        await espera(5000 * i);
      }
    }
    console.log('[admin] push não saiu: o commit ficou na rig e sobe no próximo push dos robôs');
  });
}

function cors(req: IncomingMessage, res: ServerResponse) {
  const o = req.headers.origin;
  if (o && ORIGENS.has(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function json(res: ServerResponse, status: number, dado: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(dado));
}

async function corpoJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let tam = 0;
  const partes: Buffer[] = [];
  for await (const c of req) {
    tam += (c as Buffer).length;
    if (tam > 300_000) throw new Error('corpo grande demais');
    partes.push(c as Buffer);
  }
  const t = Buffer.concat(partes).toString('utf8');
  return t ? (JSON.parse(t) as Record<string, unknown>) : {};
}

const raizes: Raizes = { repo: REPO };

// Rotas públicas dos fotógrafos (/pub/...): sem senha, então com limite por IP.
const usoPub = new Map<string, { n: number; desde: number }>();
function limitePub(chave: string, max: number, janelaMs: number, agora: number): boolean {
  const u = usoPub.get(chave);
  if (!u || agora - u.desde > janelaMs) {
    if (usoPub.size > 5000) usoPub.clear();
    usoPub.set(chave, { n: 1, desde: agora });
    return true;
  }
  return ++u.n <= max;
}
async function corpoBinario(req: IncomingMessage, max: number): Promise<Buffer> {
  let tam = 0;
  const partes: Buffer[] = [];
  for await (const c of req) {
    tam += (c as Buffer).length;
    if (tam > max) throw new Error('Arquivo grande demais.');
    partes.push(c as Buffer);
  }
  return Buffer.concat(partes);
}
// Várias fotos seguidas viram UM push (um deploy só).
let pushFotos: NodeJS.Timeout | undefined;
function empurrarFotos() {
  clearTimeout(pushFotos);
  pushFotos = setTimeout(() => empurrarDepois(), 90_000);
}
const vigia = criarVigiaAoVivo(
  process.env.YOUTUBE_LIVE_URL || CANAL_LIVE_PADRAO,
  fetch,
  console.log,
  process.env.YOUTUBE_API_KEY ? { chave: process.env.YOUTUBE_API_KEY, canalId: process.env.YOUTUBE_CANAL_ID } : undefined,
);

export function criarServidor(token: string) {
  return createServer(async (req, res) => {
    cors(req, res);
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    const url = new URL(req.url ?? '/', 'http://x');
    const rota = url.pathname.startsWith(PREFIXO) ? url.pathname.slice(PREFIXO.length) || '/' : url.pathname;
    if (rota === '/api/saude') return json(res, 200, { ok: true });
    // Público (o site inteiro pergunta): a Vercel guarda 60 s no cache, a rig não leva pancada.
    if (rota === '/api/aovivo') {
      const s = vigia.status();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=30, s-maxage=60', 'Access-Control-Allow-Origin': '*' });
      return void res.end(JSON.stringify({ aoVivo: s.aoVivo, videoId: s.aoVivo ? s.videoId ?? null : null, url: s.url, desde: s.desde ?? null, verificadoEm: s.verificadoEm ?? null }));
    }

    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').split(',')[0].trim();
    const agora = Date.now();

    if (rota.startsWith('/pub/')) {
      try {
        if (req.method === 'POST' && rota === '/pub/cadastro') {
          if (!limitePub(`cad:${ip}`, 5, 3_600_000, agora)) return json(res, 429, { erro: 'Muitos cadastros deste endereço. Tente mais tarde.' });
          const b = await corpoJson(req);
          if (b.site) return json(res, 200, { ok: true }); // campo-isca: robô preenche, gente não
          const f = cadastrar(raizes, b, new Date().toISOString());
          console.log(`[admin] fotógrafo cadastrado: ${f.id}`);
          return json(res, 200, { ok: true });
        }
        if (req.method === 'GET' && rota === '/pub/eu') {
          if (!limitePub(`eu:${ip}`, 60, 3_600_000, agora)) return json(res, 429, { erro: 'Muitas tentativas. Tente mais tarde.' });
          const f = porToken(raizes, url.searchParams.get('t') ?? '');
          if (!f) return json(res, 404, { erro: 'Link de envio inválido.' });
          return json(res, 200, { nome: f.nome, instagram: f.instagram ?? null, enviadas: f.enviadas });
        }
        if (req.method === 'POST' && rota === '/pub/foto') {
          if (!limitePub(`foto:${ip}`, 80, 3_600_000, agora)) return json(res, 429, { erro: 'Muitos envios seguidos. Tente mais tarde.' });
          const t = url.searchParams.get('t') ?? '';
          if (!porToken(raizes, t)) return json(res, 404, { erro: 'Link de envio inválido.' });
          const bytes = await corpoBinario(req, MAX_BYTES);
          const r = await comGit(async () => {
            const x = await receberFoto(raizes, t, url.searchParams.get('cidade') ?? '', url.searchParams.get('legenda') ?? '', bytes, new Date().toISOString());
            await commitar(x.caminhos, `foto de colaborador: ${x.foto.arquivo.split('/')[2]} (${x.fotografo.slice(0, 40)})`);
            return x;
          });
          empurrarFotos();
          console.log(`[admin] foto recebida: ${r.foto.arquivo}`);
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { erro: 'rota não existe' });
      } catch (e) {
        return json(res, 400, { erro: e instanceof Error ? e.message : String(e) });
      }
    }
    if (bloqueado(ip, agora)) return json(res, 429, { erro: 'muitas tentativas; espere 15 minutos' });
    const auth = String(req.headers.authorization ?? '');
    if (!tokenConfere(auth.replace(/^Bearer\s+/i, ''), token)) {
      registrarFalha(ip, agora);
      await new Promise((r) => setTimeout(r, 400));
      return json(res, 401, { erro: 'senha inválida' });
    }
    falhas.delete(ip);

    try {
      if (req.method === 'GET' && rota === '/api/painel') return json(res, 200, await painel(raizes, process.env, undefined, vigia.status()));
      if (req.method === 'GET' && rota === '/api/fila') return json(res, 200, { itens: listarFila(raizes) });
      if (req.method === 'GET' && rota === '/api/item') return json(res, 200, lerItem(raizes, url.searchParams.get('id') ?? ''));
      if (req.method === 'POST' && rota === '/api/aprovar') {
        const b = await corpoJson(req);
        const id = String(b.id ?? '');
        const editado = typeof b.markdown === 'string' ? b.markdown : undefined;
        const r = await comGit(async () => {
          const m = moverParaSite(raizes, id, editado, new Date().toISOString());
          await commitar([m.destino], `aprovação: ${m.titulo.slice(0, 70)}`);
          return m;
        });
        empurrarDepois();
        console.log(`[admin] aprovada ${id} → ${r.url}`);
        return json(res, 200, { ok: true, url: r.url, titulo: r.titulo });
      }
      if (req.method === 'POST' && rota === '/api/aprovar-lote') {
        const b = await corpoJson(req);
        const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string').slice(0, 60) : [];
        if (!ids.length) return json(res, 400, { erro: 'nenhuma matéria selecionada' });
        const r = await comGit(async () => {
          const agoraIso = new Date().toISOString();
          const ok: { id: string; url: string; titulo: string; destino: string }[] = [];
          const erros: { id: string; erro: string }[] = [];
          for (const id of ids) {
            try {
              const m = moverParaSite(raizes, id, undefined, agoraIso);
              ok.push({ id, url: m.url, titulo: m.titulo, destino: m.destino });
            } catch (e) {
              erros.push({ id, erro: e instanceof Error ? e.message : String(e) });
            }
          }
          if (ok.length) await commitar(ok.map((x) => x.destino), `aprovação em lote: ${ok.length} matéria(s)`);
          return { ok, erros };
        });
        if (r.ok.length) empurrarDepois();
        console.log(`[admin] lote: ${r.ok.length} aprovada(s), ${r.erros.length} erro(s)`);
        return json(res, 200, { ok: true, publicadas: r.ok.map(({ destino: _d, ...x }) => x), erros: r.erros });
      }
      if (req.method === 'GET' && rota === '/api/audiencia') return json(res, 200, await audiencia(process.env));
      if (req.method === 'GET' && rota === '/api/urgentes') return json(res, 200, { itens: listarUrgentes(raizes, new Date().toISOString()) });
      if (req.method === 'POST' && rota === '/api/alerta') {
        const b = await corpoJson(req);
        const arquivo = String(b.arquivo ?? '');
        const u = listarUrgentes(raizes, new Date().toISOString(), 72).find((x) => x.arquivo === arquivo);
        if (!u) return json(res, 404, { erro: 'notícia urgente não encontrada' });
        if (u.decisao) return json(res, 409, { erro: `já decidido: ${u.decisao.acao}` });
        if (b.acao === 'ignorar') {
          registrarDecisao(raizes, arquivo, { acao: 'ignorado', em: new Date().toISOString() });
          return json(res, 200, { ok: true });
        }
        const r = await dispararAlerta(u.url, process.env);
        registrarDecisao(raizes, arquivo, { acao: 'enviado', em: new Date().toISOString(), enviados: r.enviados ?? 0 });
        console.log(`[admin] alerta urgente enviado: ${u.titulo} (${r.enviados ?? 0})`);
        return json(res, 200, { ok: true, enviados: r.enviados ?? 0, pulado: r.pulado });
      }
      if (req.method === 'GET' && rota === '/api/reels') return json(res, 200, { itens: listarReels(raizes) });
      if (req.method === 'POST' && rota === '/api/reel') {
        const b = await corpoJson(req);
        const acao = b.acao === 'recusar' ? 'recusar' : b.acao === 'aprovar' ? 'aprovar' : null;
        if (!acao) return json(res, 400, { erro: 'ação inválida' });
        const p = decidirReel(raizes, String(b.id ?? ''), { acao, manchete: b.manchete, roteiro: b.roteiro, legenda: b.legenda, motivo: b.motivo }, new Date().toISOString());
        console.log(`[admin] reel ${acao}: ${p.id}`);
        return json(res, 200, { ok: true, item: p });
      }
      if (req.method === 'GET' && rota === '/api/fotografos') return json(res, 200, resumoFotografos(raizes));
      if (req.method === 'POST' && rota === '/api/fotografo') {
        const b = await corpoJson(req);
        const acao = b.acao === 'aprovar' ? 'aprovar' : b.acao === 'recusar' ? 'recusar' : null;
        if (!acao) return json(res, 400, { erro: 'ação inválida' });
        const f = decidirFotografo(raizes, String(b.id ?? ''), acao, new Date().toISOString());
        console.log(`[admin] fotógrafo ${acao}: ${f.id}`);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && rota === '/api/foto-remover') {
        const b = await corpoJson(req);
        await comGit(async () => {
          const x = removerFoto(raizes, String(b.arquivo ?? ''));
          await commitar(x.caminhos, `foto de colaborador removida: ${String(b.arquivo).split('/').pop()}`);
        });
        empurrarDepois();
        console.log(`[admin] foto removida: ${b.arquivo}`);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && rota === '/api/melhorias') return json(res, 200, await melhorias(raizes));
      if (req.method === 'POST' && rota === '/api/melhoria') {
        const b = await corpoJson(req);
        decidirMelhoria(raizes, String(b.id ?? ''), String(b.acao ?? '') as Acao, new Date().toISOString(), typeof b.titulo === 'string' ? b.titulo : undefined);
        console.log(`[admin] melhoria ${b.acao}: ${b.id}`);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && rota === '/api/recusar') {
        const b = await corpoJson(req);
        recusar(raizes, String(b.id ?? ''), String(b.motivo ?? ''), new Date().toISOString());
        console.log(`[admin] recusada ${b.id}`);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { erro: 'rota não existe' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return json(res, 400, { erro: msg });
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const token = process.env.ADMIN_TOKEN ?? '';
  if (token.length < 24) {
    console.error('admin: ADMIN_TOKEN ausente ou curto (mín. 24 caracteres) em services/agents/.env — não vou subir sem senha');
    process.exit(1);
  }
  criarServidor(token).listen(PORTA, '127.0.0.1', () => console.log(`[admin] ouvindo em 127.0.0.1:${PORTA} (${REPO})`));
  void vigia.checar();
  setInterval(() => void vigia.checar(), 120_000);
}
