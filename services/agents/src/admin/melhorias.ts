// Agente de melhorias (03/12/2026, pedido do Rafael: "um agente que fica sugerindo conforme avançamos").
// Não usa IA: mede o que existe na rig e aplica regras fixas. Cada sugestão traz o NÚMERO que a motivou.
// Nunca altera nada: o Rafael aceita, adia ou recusa na aba "Melhorias" do /admin; a decisão fica em
// services/agents/fila-aprovacao/melhorias.json (fora do git). Recusada não volta; adiada some por 7 dias;
// aceita vira a lista de afazeres ("aceitas") para quem for executar.
// coletar() lê a rig; sugerir() é pura e testável.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { filaDir, listarFila, type Raizes } from './fila.ts';
import { avaliar, coletar as coletarOperacao, type Alerta } from './operacao.ts';

const run = promisify(execFile);

export interface CidadeMedida {
  slug: string;
  nome: string;
  populacao?: number;
  temFonte: boolean; // está em prefeituras.py
  temFotos: boolean; // data/fotos/<slug>.json
  notas7d: number;
  oficiais7d: number; // notas com fonte_tipo oficial (texto completo)
  total: number;
  ultima?: string; // AAAA-MM-DD da nota mais nova
}

export interface Medidas {
  agora: string;
  cidades: CidadeMedida[];
  fila: number;
  alertasOperacao: Alerta[];
}

export interface Sugestao {
  id: string; // estável: a decisão do Rafael fica presa a ele
  titulo: string;
  porque: string; // o número
  esforco: 'baixo' | 'médio' | 'alto';
  peso: number; // ordenação (maior primeiro)
  exemplos?: string[];
}

export type Acao = 'aceita' | 'adiada' | 'recusada' | 'feita';
export type Decisoes = Record<string, { acao: Acao; em: string; titulo?: string }>;

const dia = (iso: string, menos = 0) => new Date(Date.parse(iso) - menos * 86_400_000 - 3 * 3_600_000).toISOString().slice(0, 10); // Brasília

/** Slugs com fonte de prefeitura: pergunta ao próprio prefeituras.py (fonte única). */
async function slugsComFonte(repo: string): Promise<Set<string>> {
  try {
    const { stdout } = await run(
      'python3',
      ['-c', 'import json,prefeituras as p;print(json.dumps(sorted(set(p.FEEDS_PREFEITURAS)|set(p.FEEDS_RESUMO)|set(p.PAGINAS_PREFEITURAS))))'],
      { cwd: repo, timeout: 15_000 },
    );
    return new Set(JSON.parse(stdout) as string[]);
  } catch {
    return new Set();
  }
}

export async function coletar(r: Raizes, agoraIso = new Date().toISOString()): Promise<Medidas> {
  const base = join(r.repo, 'content', 'cidades');
  const fontes = await slugsComFonte(r.repo);
  const corte = dia(agoraIso, 7);
  const cidades: CidadeMedida[] = [];
  for (const slug of existsSync(base) ? readdirSync(base) : []) {
    const idx = join(base, slug, '_index.md');
    if (!existsSync(idx)) continue;
    const t = readFileSync(idx, 'utf8');
    const notas = readdirSync(join(base, slug)).filter((f) => /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(f)).sort();
    const recentes = notas.filter((f) => f.slice(0, 10) >= corte);
    cidades.push({
      slug,
      nome: /^title:\s*"(.+?)"/m.exec(t)?.[1] ?? slug,
      populacao: Number(/^populacao:\s*(\d+)/m.exec(t)?.[1]) || undefined,
      temFonte: fontes.has(slug),
      temFotos: existsSync(join(r.repo, 'data', 'fotos', `${slug}.json`)),
      notas7d: recentes.length,
      oficiais7d: recentes.filter((f) => /^fonte_tipo:\s*"?oficial/m.test(readFileSync(join(base, slug, f), 'utf8').slice(0, 1500))).length,
      total: notas.length,
      ultima: notas.at(-1)?.slice(0, 10),
    });
  }
  return { agora: agoraIso, cidades, fila: listarFila(r).length, alertasOperacao: avaliar(await coletarOperacao(r.repo, agoraIso)) };
}

const nomes = (l: CidadeMedida[], n = 6) => l.slice(0, n).map((c) => c.nome);
const porPop = (a: CidadeMedida, b: CidadeMedida) => (b.populacao ?? 0) - (a.populacao ?? 0);

export function sugerir(m: Medidas): Sugestao[] {
  const s: Sugestao[] = [];
  const c = m.cidades;
  const total = c.length || 1;

  // 1. Operação com problema vem antes de qualquer ideia.
  for (const a of m.alertasOperacao.filter((x) => x.nivel === 'grave')) {
    s.push({ id: `operacao:${a.texto.replace(/\d+/g, 'N').slice(0, 40)}`, titulo: 'Resolver problema de operação', porque: a.texto, esforco: 'baixo', peso: 100 });
  }

  // 2. Fonte de prefeitura cadastrada que não rendeu texto completo em 7 dias: quebrou ou mudou de endereço.
  const quebradas = c.filter((x) => x.temFonte && x.oficiais7d === 0);
  if (quebradas.length) {
    s.push({
      id: 'fontes-sem-render',
      titulo: 'Conferir fontes de prefeitura que pararam de render',
      porque: `${quebradas.length} de ${c.filter((x) => x.temFonte).length} cidades com fonte oficial não publicaram nenhuma matéria completa em 7 dias (fonte cadastrada há menos de uma semana também aparece aqui até render).`,
      esforco: 'médio',
      peso: 80,
      exemplos: nomes(quebradas.sort(porPop)),
    });
  }

  // 3. Cidade que já rende nota curta todo dia e não tem fonte oficial: é onde uma fonte vira página indexável.
  const pedem = c.filter((x) => !x.temFonte && x.notas7d >= 7).sort((a, b) => b.notas7d - a.notas7d);
  if (pedem.length) {
    s.push({
      id: 'fontes-para-cidades-ativas',
      titulo: 'Procurar fonte oficial para as cidades que mais rendem nota curta',
      porque: `${pedem.length} cidades tiveram 7 ou mais notas em 7 dias, todas curtas (fora do Google) por falta de fonte com texto completo.`,
      esforco: 'médio',
      peso: 70,
      exemplos: pedem.slice(0, 6).map((x) => `${x.nome} (${x.notas7d})`),
    });
  }

  // 4. Cidades que nunca receberam notícia: página vazia não ajuda o domínio.
  const vazias = c.filter((x) => x.total === 0);
  if (vazias.length / total >= 0.15) {
    s.push({
      id: 'cidades-vazias',
      titulo: 'Decidir o que fazer com as cidades que nunca tiveram notícia',
      porque: `${vazias.length} de ${c.length} cidades (${Math.round((vazias.length / total) * 100)}%) estão sem nenhuma notícia. Opções: mais visitas por ciclo, busca mais ampla ou tirar do ar as que não rendem.`,
      esforco: 'médio',
      peso: 60,
      exemplos: nomes(vazias.sort(porPop)),
    });
  }

  // 5. Cidades paradas: tinham notícia e secaram.
  const corte14 = dia(m.agora, 14);
  const secas = c.filter((x) => x.total > 0 && (x.ultima ?? '') < corte14);
  if (secas.length >= 10) {
    s.push({
      id: 'cidades-secas',
      titulo: 'Rever a busca das cidades que pararam de receber notícia',
      porque: `${secas.length} cidades não recebem nada há mais de 14 dias.`,
      esforco: 'médio',
      peso: 50,
      exemplos: nomes(secas.sort(porPop)),
    });
  }

  // 6. Cidade ativa sem banco de fotos: toda matéria sai com o fundo da marca.
  const semFoto = c.filter((x) => !x.temFotos && x.notas7d >= 5).sort((a, b) => b.notas7d - a.notas7d);
  if (semFoto.length >= 5) {
    s.push({
      id: 'fotos-para-cidades-ativas',
      titulo: 'Montar banco de fotos das cidades ativas que ainda não têm',
      porque: `${semFoto.length} cidades com 5 ou mais notas na semana publicam sem foto.`,
      esforco: 'alto',
      peso: 40,
      exemplos: semFoto.slice(0, 6).map((x) => `${x.nome} (${x.notas7d})`),
    });
  }

  // 7. Fila acumulada: o gargalo é a aprovação, não o robô.
  if (m.fila >= 15) {
    s.push({ id: 'fila-acumulada', titulo: 'Esvaziar a fila de aprovação', porque: `${m.fila} itens esperando sua decisão na aba Aprovar.`, esforco: 'baixo', peso: 45 });
  }

  return s.sort((a, b) => b.peso - a.peso);
}

const arq = (r: Raizes) => join(filaDir(r, 'nacional'), 'melhorias.json');

export function decisoes(r: Raizes): Decisoes {
  try {
    return JSON.parse(readFileSync(arq(r), 'utf8')) as Decisoes;
  } catch {
    return {};
  }
}

export function decidir(r: Raizes, id: string, acao: Acao, agoraIso: string, titulo?: string): void {
  if (!/^[\w:.\- ãáàâéêíóôõúçÃÁÉÍÓÚÇ]{3,80}$/.test(id)) throw new Error('id inválido');
  if (!['aceita', 'adiada', 'recusada', 'feita'].includes(acao)) throw new Error('ação inválida');
  const d = decisoes(r);
  d[id] = { acao, em: agoraIso, titulo: titulo?.slice(0, 120) };
  writeFileSync(arq(r), JSON.stringify(d, null, 1));
}

/** O que mostrar: recusada e feita não voltam; adiada volta depois de 7 dias; aceita sai das abertas e entra em "aceitas". */
export function filtrar(todas: Sugestao[], d: Decisoes, agoraIso: string, max = 5) {
  const abertas = todas.filter((x) => {
    const dec = d[x.id];
    if (!dec) return true;
    if (dec.acao === 'adiada') return Date.parse(agoraIso) - Date.parse(dec.em) > 7 * 86_400_000;
    return false;
  });
  const aceitas = Object.entries(d)
    .filter(([, v]) => v.acao === 'aceita')
    .map(([id, v]) => ({ id, titulo: v.titulo ?? id, em: v.em, porque: todas.find((x) => x.id === id)?.porque }));
  return { abertas: abertas.slice(0, max), aceitas };
}

export async function melhorias(r: Raizes, agoraIso = new Date().toISOString()) {
  const m = await coletar(r, agoraIso);
  const comNoticia = m.cidades.filter((x) => x.total > 0).length;
  return {
    ...filtrar(sugerir(m), decisoes(r), agoraIso),
    medidas: {
      cidades: m.cidades.length,
      comNoticia,
      comFonte: m.cidades.filter((x) => x.temFonte).length,
      comFotos: m.cidades.filter((x) => x.temFotos).length,
      ativas7d: m.cidades.filter((x) => x.notas7d > 0).length,
    },
  };
}
