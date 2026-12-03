// Saúde da operação (03/12/2026): o que já quebrou sem ninguém ver.
//   - dois robo_cnb.py rodando por 3 dias (um órfão de reinício manual);
//   - robô 15 h sem publicar por .git/index.lock preso, com o log dizendo que estava tudo bem;
//   - pendrive da raiz enchendo.
// coletar() lê a rig (processos, disco, git, arquivos); avaliar() é pura e decide o que vira alerta.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface DadosOperacao {
  agora: string;
  robosCidades: number; // processos robo_cnb.py
  servicos: Record<string, string>; // nome → is-active
  discos: { ponto: string; usoPct: number; livreGB: number }[];
  travaGitMin?: number; // idade do .git/index.lock, em minutos
  commitsSemPush?: number;
  errosSync: number; // "[ERRO SYNC]" no fim do robo.log
  ultimaCidade?: string; // ISO do arquivo de notícia de cidade mais novo
  ultimaNacional?: string;
}

export interface Alerta {
  nivel: 'grave' | 'atencao';
  texto: string;
}

const SERVICOS = ['cnbnews', 'cnbnews-agents', 'cnbnews-tv', 'cnbnews-radio', 'ollama', 'languagetool'];
const ROTULO: Record<string, string> = {
  cnbnews: 'robô das cidades',
  'cnbnews-agents': 'robô nacional',
  'cnbnews-tv': 'transmissor da TV',
  'cnbnews-radio': 'rádio',
  ollama: 'Ollama (IA)',
  languagetool: 'corretor ortográfico',
};

async function saida(cmd: string, args: string[], cwd?: string): Promise<string> {
  try {
    return (await run(cmd, args, { timeout: 8000, cwd })).stdout.trim();
  } catch (e) {
    return ((e as { stdout?: string }).stdout ?? '').trim();
  }
}

/** Arquivo .md de notícia mais novo de uma pasta (ignora _index.md). */
function maisNovo(pastas: string[]): string | undefined {
  let t = 0;
  for (const p of pastas) {
    if (!existsSync(p)) continue;
    for (const f of readdirSync(p)) {
      if (!f.endsWith('.md') || f === '_index.md') continue;
      const m = statSync(join(p, f)).mtimeMs;
      if (m > t) t = m;
    }
  }
  return t ? new Date(t).toISOString() : undefined;
}

export async function coletar(repo: string, agoraIso = new Date().toISOString()): Promise<DadosOperacao> {
  const cid = join(repo, 'content', 'cidades');
  const pastasCidades = existsSync(cid) ? readdirSync(cid).map((s) => join(cid, s)).filter((p) => statSync(p).isDirectory()) : [];
  const [pgrep, df, semPush, ...ativos] = await Promise.all([
    // -x no comando inteiro não serve (o caminho do python muda); o padrão ancora no fim da linha de comando.
    saida('pgrep', ['-fc', 'python3? .*robo_cnb\\.py$']),
    saida('df', ['-BM', '--output=target,pcent,avail', '/', '/mnt/hd']),
    saida('git', ['rev-list', '--count', '@{u}..HEAD'], repo),
    ...SERVICOS.map((s) => saida('systemctl', ['is-active', s])),
  ]);
  const discos = df
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c.length === 3)
    .map(([ponto, pct, livre]) => ({ ponto, usoPct: Number(pct.replace('%', '')), livreGB: Math.round(Number(livre.replace('M', '')) / 102.4) / 10 }));
  const trava = join(repo, '.git', 'index.lock');
  const log = join(repo, 'robo.log');
  let errosSync = 0;
  if (existsSync(log)) {
    const fim = readFileSync(log).subarray(-200_000).toString('utf8');
    errosSync = (fim.match(/\[ERRO SYNC\]/g) ?? []).length;
  }
  return {
    agora: agoraIso,
    robosCidades: Number(pgrep) || 0,
    servicos: Object.fromEntries(SERVICOS.map((s, i) => [s, ativos[i] || 'desconhecido'])),
    discos,
    travaGitMin: existsSync(trava) ? Math.round((Date.parse(agoraIso) - statSync(trava).mtimeMs) / 60_000) : undefined,
    commitsSemPush: semPush === '' ? undefined : Number(semPush),
    errosSync,
    ultimaCidade: maisNovo(pastasCidades),
    ultimaNacional: maisNovo([join(repo, 'content', 'noticias')]),
  };
}

const horas = (agora: string, iso?: string) => (iso ? (Date.parse(agora) - Date.parse(iso)) / 3_600_000 : Infinity);
const fmtH = (h: number) => (h === Infinity ? 'nunca' : h < 1 ? `${Math.round(h * 60)} min` : `${Math.round(h)} h`);

/** Limites: cidades sem nota nova por 3 h (ciclo normal ≤ ~1h30); nacional por 8 h (a Agência Brasil para de madrugada). */
export const LIMITE = { cidadesH: 3, nacionalH: 8, discoAtencao: 88, discoGrave: 95, travaMin: 10, semPush: 3 };

export function avaliar(d: DadosOperacao): Alerta[] {
  const a: Alerta[] = [];
  if (d.robosCidades > 1) a.push({ nivel: 'grave', texto: `${d.robosCidades} robôs das cidades rodando ao mesmo tempo (deveria ser 1): um deles é órfão e disputa o git.` });
  if (d.robosCidades === 0) a.push({ nivel: 'grave', texto: 'Nenhum robô das cidades rodando.' });
  for (const [s, st] of Object.entries(d.servicos)) {
    if (st !== 'active') a.push({ nivel: s === 'languagetool' ? 'atencao' : 'grave', texto: `Serviço parado: ${ROTULO[s] ?? s} (${st}).` });
  }
  if (d.travaGitMin !== undefined && d.travaGitMin >= LIMITE.travaMin) a.push({ nivel: 'grave', texto: `Trava do git presa há ${d.travaGitMin} min: nada sobe para o site enquanto ela existir.` });
  if ((d.commitsSemPush ?? 0) >= LIMITE.semPush) a.push({ nivel: 'grave', texto: `${d.commitsSemPush} commits na rig que não chegaram ao GitHub: o site está atrasado.` });
  if (d.errosSync > 0) a.push({ nivel: 'atencao', texto: `${d.errosSync} falha(s) de envio no log recente do robô das cidades.` });
  const hc = horas(d.agora, d.ultimaCidade);
  if (hc >= LIMITE.cidadesH) a.push({ nivel: 'grave', texto: `Nenhuma nota de cidade nova há ${fmtH(hc)}.` });
  const hn = horas(d.agora, d.ultimaNacional);
  if (hn >= LIMITE.nacionalH) a.push({ nivel: 'atencao', texto: `Nenhuma matéria nacional nova há ${fmtH(hn)}.` });
  for (const x of d.discos) {
    if (x.usoPct >= LIMITE.discoGrave) a.push({ nivel: 'grave', texto: `Disco ${x.ponto} em ${x.usoPct}% (${x.livreGB} GB livres).` });
    else if (x.usoPct >= LIMITE.discoAtencao) a.push({ nivel: 'atencao', texto: `Disco ${x.ponto} em ${x.usoPct}% (${x.livreGB} GB livres).` });
  }
  return a;
}

export async function operacao(repo: string, agoraIso = new Date().toISOString()) {
  const dados = await coletar(repo, agoraIso);
  return { ...dados, alertas: avaliar(dados) };
}
