// Fila de reels do Instagram (scripts/reel_ig.py). Fica FORA do git: fila-aprovacao/reels/<id>/proposta.json.
// O painel lista, o Rafael edita manchete/roteiro/legenda e aprova; aí a rig grava a voz no HeyGen,
// monta o vídeo e posta pelo Zernio em segundo plano (scripts/reel_ig.py aprovar <id>, log em reel.log).
import { spawn } from 'node:child_process';
import { existsSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Raizes } from './fila.ts';

export interface Reel {
  id: string;
  estado: string; // proposta | aprovado | gravando | montando | pronto | postando | postado | erro | recusado | expirado
  msg?: string;
  estado_em?: string;
  criado_em: string;
  titulo: string;
  descricao?: string;
  url: string;
  cidade: string;
  fonte?: string;
  fonte_url?: string;
  chip: string;
  manchete: string;
  roteiro: string;
  legenda: string;
  alertas: string[];
  foto?: string;
  credito?: string;
  duracao?: number;
  post_id?: string;
}

const ID = /^[a-z0-9][a-z0-9-]{2,90}$/;
export const reelsDir = (r: Raizes) => join(r.repo, 'fila-aprovacao', 'reels');
const arq = (r: Raizes, id: string) => {
  if (!ID.test(id)) throw new Error('id inválido');
  return join(reelsDir(r), id, 'proposta.json');
};

export function lerReel(r: Raizes, id: string): Reel {
  const a = arq(r, id);
  if (!existsSync(a)) throw new Error('reel não encontrado');
  return JSON.parse(readFileSync(a, 'utf8')) as Reel;
}

function gravarReel(r: Raizes, p: Reel) {
  const a = arq(r, p.id);
  writeFileSync(a + '.tmp', JSON.stringify(p, null, 1));
  renameSync(a + '.tmp', a);
}

// Mais novos primeiro; expirados e recusados com mais de 2 dias saem da lista.
export function listarReels(r: Raizes, agoraMs = Date.now()): Reel[] {
  const d = reelsDir(r);
  if (!existsSync(d)) return [];
  const out: Reel[] = [];
  for (const nome of readdirSync(d)) {
    if (!ID.test(nome) || !existsSync(join(d, nome, 'proposta.json'))) continue;
    try {
      const p = lerReel(r, nome);
      if (p.estado === 'expirado') continue;
      if ((p.estado === 'recusado' || p.estado === 'postado') && agoraMs - Date.parse(p.estado_em ?? p.criado_em) > 2 * 86400e3) continue;
      out.push(p);
    } catch {
      /* arquivo sendo gravado: aparece no próximo minuto */
    }
  }
  return out.sort((a, b) => b.criado_em.localeCompare(a.criado_em));
}

const limpo = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r/g, '').trim().slice(0, max) : undefined);

export interface Decisao {
  acao: 'aprovar' | 'recusar';
  manchete?: unknown;
  roteiro?: unknown;
  legenda?: unknown;
  motivo?: unknown;
}

// Só proposta (ou erro, para tentar de novo) pode ser decidida. Aprovar grava as edições e dispara o robô.
export function decidirReel(r: Raizes, id: string, d: Decisao, agoraIso: string, disparar = dispararRobo): Reel {
  const p = lerReel(r, id);
  if (!['proposta', 'erro'].includes(p.estado)) throw new Error(`este reel já está "${p.estado}"`);
  if (d.acao === 'recusar') {
    p.estado = 'recusado';
    p.msg = limpo(d.motivo, 300) ?? '';
    p.estado_em = agoraIso;
    gravarReel(r, p);
    return p;
  }
  const manchete = limpo(d.manchete, 90);
  const roteiro = limpo(d.roteiro, 1200);
  const legenda = limpo(d.legenda, 2100);
  if (manchete !== undefined) p.manchete = manchete;
  if (roteiro !== undefined) p.roteiro = roteiro.replace(/\s+/g, ' ');
  if (legenda !== undefined) p.legenda = legenda;
  if (!p.manchete || !p.roteiro || !p.legenda) throw new Error('manchete, roteiro e legenda não podem ficar vazios');
  if (p.roteiro.split(/\s+/).length > 140) throw new Error('roteiro longo demais (máx. ~140 palavras, uns 50 s)');
  // só um reel por vez na rig (HeyGen + ffmpeg dividem a máquina com a TV)
  const ocupado = listarReels(r).find((x) => x.id !== id && ['aprovado', 'gravando', 'montando', 'postando'].includes(x.estado));
  if (ocupado) throw new Error(`espere o reel "${ocupado.manchete}" terminar (${ocupado.estado})`);
  p.estado = 'aprovado';
  p.msg = 'na fila da rig';
  p.estado_em = agoraIso;
  gravarReel(r, p);
  disparar(r, id);
  return p;
}

export function dispararRobo(r: Raizes, id: string) {
  const log = openSync(join(r.repo, 'reel.log'), 'a');
  const filho = spawn('python3', ['scripts/reel_ig.py', 'aprovar', id], { cwd: r.repo, detached: true, stdio: ['ignore', log, log] });
  filho.unref();
}
