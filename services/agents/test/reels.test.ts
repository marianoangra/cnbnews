import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decidirReel, listarReels, reelsDir } from '../src/admin/reels.ts';

function repoComReels(...estados: [string, string][]) {
  const repo = mkdtempSync(join(tmpdir(), 'cnb-reels-'));
  for (const [id, estado] of estados) {
    mkdirSync(join(reelsDir({ repo }), id), { recursive: true });
    writeFileSync(
      join(reelsDir({ repo }), id, 'proposta.json'),
      JSON.stringify({ id, estado, criado_em: `2026-11-28T0${estados.length}:00:00-03:00`, titulo: 'Enem', url: 'u', cidade: 'Brasil', chip: 'BRASIL', manchete: 'M', roteiro: 'Pediu pra refazer o Enem?', legenda: 'L', alertas: [] }),
    );
  }
  return { repo };
}

test('aprovar grava as edições e dispara o robô uma vez', () => {
  const r = repoComReels(['2026-11-28-enem', 'proposta']);
  const disparados: string[] = [];
  const p = decidirReel(r, '2026-11-28-enem', { acao: 'aprovar', manchete: ' Enem: saiu o resultado ', roteiro: 'Linha um.\r\n  Linha dois.' }, '2026-11-28T10:00:00Z', (_r, id) => disparados.push(id));
  assert.equal(p.estado, 'aprovado');
  assert.equal(p.manchete, 'Enem: saiu o resultado');
  assert.equal(p.roteiro, 'Linha um. Linha dois.');
  assert.deepEqual(disparados, ['2026-11-28-enem']);
  const salvo = JSON.parse(readFileSync(join(reelsDir(r), '2026-11-28-enem', 'proposta.json'), 'utf8'));
  assert.equal(salvo.estado, 'aprovado');
});

test('não aprova duas vezes nem com outro reel em produção', () => {
  const r = repoComReels(['2026-11-28-a', 'gravando'], ['2026-11-28-b', 'proposta']);
  assert.throws(() => decidirReel(r, '2026-11-28-a', { acao: 'aprovar' }, 'x', () => {}), /já está "gravando"/);
  assert.throws(() => decidirReel(r, '2026-11-28-b', { acao: 'aprovar' }, 'x', () => {}), /espere o reel/);
});

test('recusar não dispara nada; id com caminho é recusado', () => {
  const r = repoComReels(['2026-11-28-enem', 'proposta']);
  const p = decidirReel(r, '2026-11-28-enem', { acao: 'recusar', motivo: 'fraca' }, 'x', () => assert.fail('não devia disparar'));
  assert.equal(p.estado, 'recusado');
  assert.throws(() => decidirReel(r, '../../etc', { acao: 'recusar' }, 'x'), /id inválido/);
});

test('roteiro vazio ou longo demais é barrado', () => {
  const r = repoComReels(['2026-11-28-enem', 'proposta']);
  assert.throws(() => decidirReel(r, '2026-11-28-enem', { acao: 'aprovar', roteiro: '  ' }, 'x', () => {}), /não podem ficar vazios/);
  assert.throws(() => decidirReel(r, '2026-11-28-enem', { acao: 'aprovar', roteiro: 'palavra '.repeat(150) }, 'x', () => {}), /longo demais/);
});

test('lista some com expirados', () => {
  const r = repoComReels(['2026-11-28-a', 'expirado'], ['2026-11-28-b', 'proposta']);
  assert.deepEqual(listarReels(r).map((x) => x.id), ['2026-11-28-b']);
});
