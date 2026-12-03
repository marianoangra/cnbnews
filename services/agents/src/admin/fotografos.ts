// Fotógrafos colaboradores (03/12/2026, ideia do Rafael): amigos fotógrafos mandam fotos autênticas das cidades.
//   1. cadastro público em /fotografos/ (nome, cidade, contato, Instagram, aceite do termo) → fica PENDENTE;
//   2. o Rafael aprova a PESSOA na aba "Fotógrafos" do /admin e manda a ela o link pessoal de envio (sem senha);
//   3. a foto enviada por pessoa aprovada entra DIRETO no banco da cidade (decisão do Rafael), com crédito e link
//      do Instagram; o Rafael pode tirar qualquer foto do ar pela mesma aba.
// Sem pagamento: só crédito (está no termo da página). Dados de contato ficam em
// services/agents/fila-aprovacao/fotografos.json, FORA do git (o repositório é público). No git vão só a foto,
// o nome para o crédito e o Instagram, que são públicos por definição.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { filaDir, type Raizes } from './fila.ts';

const run = promisify(execFile);

export type Status = 'pendente' | 'aprovado' | 'recusado';
export interface Fotografo {
  id: string;
  nome: string;
  cidade: string; // texto livre: onde mora / fotografa
  contato: string; // WhatsApp ou e-mail
  instagram?: string; // só o usuário, sem @
  status: Status;
  token?: string; // link pessoal de envio; só existe depois de aprovado
  criadoEm: string;
  decididoEm?: string;
  enviadas: number;
  enviosDia?: { dia: string; n: number };
}
export interface FotoBanco {
  arquivo: string;
  legenda: string;
  autor: string;
  licenca: string;
  fonte: string;
  tema: string;
  colaborador?: string; // id do fotógrafo
  instagram?: string;
  enviadaEm?: string;
}

export const MAX_POR_DIA = 40;
export const MAX_BYTES = 6_000_000;
const SLUG = /^[a-z0-9-]{2,60}$/;

const arq = (r: Raizes) => join(filaDir(r, 'nacional'), 'fotografos.json');
export function ler(r: Raizes): Fotografo[] {
  try {
    return JSON.parse(readFileSync(arq(r), 'utf8')) as Fotografo[];
  } catch {
    return [];
  }
}
function gravar(r: Raizes, l: Fotografo[]) {
  mkdirSync(filaDir(r, 'nacional'), { recursive: true });
  writeFileSync(arq(r), JSON.stringify(l, null, 1));
}

/** Tira espaços, quebras e caracteres de controle; corta no tamanho. */
export const limpo = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** "@fulano", "instagram.com/fulano/" ou "fulano" → "fulano"; inválido → undefined. */
export function usuarioInstagram(v: unknown): string | undefined {
  const s = String(v ?? '').trim().replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '');
  return /^[a-zA-Z0-9._]{2,30}$/.test(s) ? s.toLowerCase() : undefined;
}

export function cadastrar(r: Raizes, b: Record<string, unknown>, agoraIso: string): Fotografo {
  const nome = limpo(b.nome, 80);
  const cidade = limpo(b.cidade, 80);
  const contato = limpo(b.contato, 120);
  if (nome.length < 5 || !nome.includes(' ')) throw new Error('Informe nome e sobrenome: é o nome que aparece no crédito.');
  if (cidade.length < 3) throw new Error('Informe a sua cidade.');
  if (contato.length < 8) throw new Error('Informe um WhatsApp ou e-mail para a redação falar com você.');
  if (b.termo !== true) throw new Error('É preciso aceitar o termo de uso das fotos.');
  const l = ler(r);
  const igual = l.find((f) => f.contato.toLowerCase() === contato.toLowerCase() && f.status !== 'recusado');
  if (igual) return igual; // segundo envio do mesmo contato não duplica
  if (l.filter((f) => f.status === 'pendente').length >= 200) throw new Error('Muitos cadastros esperando análise. Tente de novo em alguns dias.');
  const f: Fotografo = { id: randomBytes(6).toString('hex'), nome, cidade, contato, instagram: usuarioInstagram(b.instagram), status: 'pendente', criadoEm: agoraIso, enviadas: 0 };
  l.push(f);
  gravar(r, l);
  return f;
}

export function decidir(r: Raizes, id: string, acao: 'aprovar' | 'recusar', agoraIso: string): Fotografo {
  const l = ler(r);
  const f = l.find((x) => x.id === id);
  if (!f) throw new Error('cadastro não encontrado');
  f.status = acao === 'aprovar' ? 'aprovado' : 'recusado';
  f.decididoEm = agoraIso;
  if (acao === 'aprovar') f.token ??= randomBytes(24).toString('base64url');
  else delete f.token; // recusar depois de aprovado corta o link de envio
  gravar(r, l);
  return f;
}

export function porToken(r: Raizes, token: string): Fotografo | undefined {
  if (!/^[\w-]{20,60}$/.test(token)) return undefined;
  return ler(r).find((f) => f.status === 'aprovado' && f.token === token);
}

const bancoArq = (r: Raizes, slug: string) => join(r.repo, 'data', 'fotos', `${slug}.json`);
export function lerBanco(r: Raizes, slug: string): FotoBanco[] {
  try {
    return JSON.parse(readFileSync(bancoArq(r, slug), 'utf8')) as FotoBanco[];
  } catch {
    return [];
  }
}
const gravarBanco = (r: Raizes, slug: string, l: FotoBanco[]) => {
  mkdirSync(join(r.repo, 'data', 'fotos'), { recursive: true });
  writeFileSync(bancoArq(r, slug), JSON.stringify(l, null, 1) + '\n');
};

export const cidadeExiste = (r: Raizes, slug: string) => SLUG.test(slug) && existsSync(join(r.repo, 'content', 'cidades', slug, '_index.md'));

/** Recebe a foto de um fotógrafo aprovado e põe no banco da cidade. Devolve os caminhos a commitar. */
export async function receberFoto(r: Raizes, token: string, slug: string, legendaBruta: unknown, bytes: Buffer, agoraIso: string) {
  const l = ler(r);
  const f = l.find((x) => x.status === 'aprovado' && x.token === token && /^[\w-]{20,60}$/.test(token));
  if (!f) throw new Error('Link de envio inválido. Peça um novo à redação.');
  if (!cidadeExiste(r, slug)) throw new Error('Cidade não encontrada no portal.');
  const legenda = limpo(legendaBruta, 140);
  if (legenda.length < 8) throw new Error('Escreva uma legenda: o que aparece na foto e onde fica.');
  if (bytes.length < 20_000 || bytes.length > MAX_BYTES) throw new Error('Arquivo fora do tamanho aceito.');
  const dia = agoraIso.slice(0, 10);
  if (f.enviosDia?.dia === dia && f.enviosDia.n >= MAX_POR_DIA) throw new Error(`Limite de ${MAX_POR_DIA} fotos por dia atingido. Continue amanhã.`);

  const nomeArq = `${slug}-c${f.id.slice(0, 4)}${randomBytes(3).toString('hex')}`;
  const pasta = join(r.repo, 'static', 'fotos', slug);
  mkdirSync(pasta, { recursive: true });
  const tmp = join(tmpdir(), `${nomeArq}.envio`);
  const saida = join(pasta, `${nomeArq}.jpg`);
  const mini = join(pasta, `${nomeArq}-480.jpg`);
  writeFileSync(tmp, bytes);
  try {
    await run('python3', [join(r.repo, 'scripts', 'foto_colaborador.py'), tmp, saida, mini], { timeout: 60_000 });
  } catch (e) {
    rmSync(saida, { force: true });
    rmSync(mini, { force: true });
    const motivo = ((e as { stdout?: string }).stdout ?? '').trim().split('\n').pop();
    throw new Error(motivo || 'Não consegui processar a foto.');
  } finally {
    rmSync(tmp, { force: true });
  }
  const banco = lerBanco(r, slug);
  const foto: FotoBanco = { arquivo: `/fotos/${slug}/${nomeArq}.jpg`, legenda, autor: f.nome, licenca: '', fonte: '', tema: '', colaborador: f.id, enviadaEm: agoraIso };
  if (f.instagram) foto.instagram = `https://www.instagram.com/${f.instagram}/`;
  banco.push(foto);
  gravarBanco(r, slug, banco);
  f.enviadas++;
  f.enviosDia = f.enviosDia?.dia === dia ? { dia, n: f.enviosDia.n + 1 } : { dia, n: 1 };
  gravar(r, l);
  return { foto, caminhos: [saida, mini, bancoArq(r, slug)], fotografo: f.nome };
}

/** Tira uma foto de colaborador do ar (só as de colaborador: as do Wikimedia saem pelo fluxo normal). */
export function removerFoto(r: Raizes, arquivo: string) {
  const m = /^\/fotos\/([a-z0-9-]{2,60})\/([a-z0-9-]+-c[a-f0-9]{10})\.jpg$/.exec(arquivo);
  if (!m) throw new Error('arquivo inválido');
  const [, slug, nome] = m;
  const banco = lerBanco(r, slug);
  if (!banco.some((x) => x.arquivo === arquivo && x.colaborador)) throw new Error('foto não encontrada');
  gravarBanco(r, slug, banco.filter((x) => x.arquivo !== arquivo));
  const pasta = join(r.repo, 'static', 'fotos', slug);
  const caminhos = [join(pasta, `${nome}.jpg`), join(pasta, `${nome}-480.jpg`)];
  for (const c of caminhos) rmSync(c, { force: true });
  return { caminhos: [...caminhos, bancoArq(r, slug)] };
}

/** Para a aba do painel: cadastros (com link de envio dos aprovados) e as fotos de colaborador que estão no ar. */
export function resumo(r: Raizes, base = 'https://news.cnbmobile.com') {
  const l = ler(r);
  const dir = join(r.repo, 'data', 'fotos');
  const fotos: (FotoBanco & { cidade: string })[] = [];
  // só abre os bancos se alguém já enviou foto
  if (l.some((f) => f.enviadas > 0) && existsSync(dir)) {
    for (const a of readdirSync(dir)) {
      if (!a.endsWith('.json')) continue;
      const slug = a.slice(0, -5);
      for (const x of lerBanco(r, slug)) if (x.colaborador) fotos.push({ ...x, cidade: slug });
    }
  }
  fotos.sort((a, b) => (b.enviadaEm ?? '').localeCompare(a.enviadaEm ?? ''));
  return {
    pendentes: l.filter((f) => f.status === 'pendente'),
    aprovados: l.filter((f) => f.status === 'aprovado').map((f) => ({ ...f, link: `${base}/fotografos/?t=${f.token}` })),
    recusados: l.filter((f) => f.status === 'recusado').length,
    fotos: fotos.slice(0, 120),
  };
}
