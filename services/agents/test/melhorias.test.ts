import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filtrar, sugerir, type CidadeMedida, type Medidas } from '../src/admin/melhorias.ts';

const AGORA = '2026-12-03T15:00:00.000Z';
const cid = (slug: string, x: Partial<CidadeMedida> = {}): CidadeMedida => ({
  slug, nome: slug, temFonte: false, temFotos: true, notas7d: 2, oficiais7d: 0, total: 10, ultima: '2026-12-03', ...x,
});
const base = (cidades: CidadeMedida[], x: Partial<Medidas> = {}): Medidas => ({ agora: AGORA, cidades, fila: 0, alertasOperacao: [], ...x });

test('portal saudável: nenhuma sugestão', () => {
  assert.deepEqual(sugerir(base([cid('a'), cid('b', { temFonte: true, oficiais7d: 3 })])), []);
});

test('problema grave de operação vem primeiro; atenção não vira sugestão', () => {
  const s = sugerir(base([cid('a', { temFonte: true })], { alertasOperacao: [{ nivel: 'grave', texto: '2 robôs das cidades rodando' }, { nivel: 'atencao', texto: 'Disco / em 90%' }] }));
  assert.equal(s[0].titulo, 'Resolver problema de operação');
  assert.equal(s.filter((x) => x.id.startsWith('operacao:')).length, 1);
});

test('fonte cadastrada sem matéria completa em 7 dias', () => {
  const s = sugerir(base([cid('registro', { temFonte: true, oficiais7d: 0 }), cid('niteroi', { temFonte: true, oficiais7d: 5 })]));
  assert.equal(s.length, 1);
  assert.match(s[0].porque, /1 de 2 cidades/);
  assert.deepEqual(s[0].exemplos, ['registro']);
});

test('cidade ativa sem fonte pede fonte; ordena pela que mais rende', () => {
  const s = sugerir(base([cid('a', { notas7d: 8 }), cid('b', { notas7d: 20 }), cid('c', { notas7d: 3 })]));
  assert.equal(s[0].id, 'fontes-para-cidades-ativas');
  assert.deepEqual(s[0].exemplos, ['b (20)', 'a (8)']);
});

test('cidades vazias só viram sugestão a partir de 15% do portal', () => {
  const cheias = Array.from({ length: 9 }, (_, i) => cid(`c${i}`));
  assert.equal(sugerir(base([...cheias, cid('v', { total: 0, notas7d: 0, ultima: undefined })])).length, 0);
  const s = sugerir(base([...cheias.slice(0, 4), cid('v', { total: 0, notas7d: 0, ultima: undefined })]));
  assert.equal(s[0].id, 'cidades-vazias');
  assert.match(s[0].porque, /1 de 5 cidades \(20%\)/);
});

test('fila acumulada', () => {
  assert.equal(sugerir(base([cid('a')], { fila: 14 })).length, 0);
  assert.match(sugerir(base([cid('a')], { fila: 22 }))[0].porque, /22 itens/);
});

test('decisões: recusada some, adiada volta em 7 dias, aceita vai para a lista de afazeres', () => {
  const todas = sugerir(base([cid('a', { notas7d: 9 })], { fila: 30 }));
  assert.equal(todas.length, 2);
  const d = {
    'fila-acumulada': { acao: 'recusada' as const, em: '2026-12-01T00:00:00Z' },
    'fontes-para-cidades-ativas': { acao: 'adiada' as const, em: '2026-12-01T00:00:00Z' },
  };
  assert.equal(filtrar(todas, d, AGORA).abertas.length, 0);
  assert.equal(filtrar(todas, d, '2026-12-09T00:00:00Z').abertas[0].id, 'fontes-para-cidades-ativas');
  const f = filtrar(todas, { 'fila-acumulada': { acao: 'aceita', em: AGORA, titulo: 'Esvaziar a fila' } }, AGORA);
  assert.equal(f.abertas.length, 1);
  assert.equal(f.aceitas[0].titulo, 'Esvaziar a fila');
  assert.match(f.aceitas[0].porque ?? '', /30 itens/);
});

test('no máximo 5 abertas por vez', () => {
  const muitas = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}`, titulo: 't', porque: 'p', esforco: 'baixo' as const, peso: i }));
  assert.equal(filtrar(muitas, {}, AGORA).abertas.length, 5);
});
