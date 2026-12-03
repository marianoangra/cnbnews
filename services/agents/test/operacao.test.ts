import assert from 'node:assert/strict';
import { test } from 'node:test';
import { avaliar, type DadosOperacao } from '../src/admin/operacao.ts';

const AGORA = '2026-12-03T15:00:00.000Z';
const ok: DadosOperacao = {
  agora: AGORA,
  robosCidades: 1,
  servicos: { cnbnews: 'active', 'cnbnews-agents': 'active', 'cnbnews-tv': 'active', 'cnbnews-radio': 'active', ollama: 'active', languagetool: 'active' },
  discos: [
    { ponto: '/', usoPct: 84, livreGB: 4.3 },
    { ponto: '/mnt/hd', usoPct: 9, livreGB: 254 },
  ],
  commitsSemPush: 0,
  errosSync: 0,
  ultimaCidade: '2026-12-03T14:20:00.000Z',
  ultimaNacional: '2026-12-03T13:00:00.000Z',
};

test('tudo normal: nenhum alerta', () => {
  assert.deepEqual(avaliar(ok), []);
});

test('dois robôs das cidades é grave (caso real de 29/11 a 03/12)', () => {
  const a = avaliar({ ...ok, robosCidades: 2 });
  assert.equal(a.length, 1);
  assert.equal(a[0].nivel, 'grave');
  assert.match(a[0].texto, /2 robôs/);
});

test('nenhum robô e serviço parado', () => {
  const a = avaliar({ ...ok, robosCidades: 0, servicos: { ...ok.servicos, cnbnews: 'failed' } });
  assert.ok(a.some((x) => /Nenhum robô/.test(x.texto)));
  assert.ok(a.some((x) => /robô das cidades \(failed\)/.test(x.texto)));
});

test('trava do git: só alerta depois de 10 min', () => {
  assert.equal(avaliar({ ...ok, travaGitMin: 2 }).length, 0);
  assert.match(avaliar({ ...ok, travaGitMin: 900 })[0].texto, /Trava do git presa há 900 min/);
});

test('cidades sem nota há mais de 3 h e commits presos', () => {
  const a = avaliar({ ...ok, ultimaCidade: '2026-12-03T00:00:00.000Z', commitsSemPush: 5 });
  assert.ok(a.some((x) => x.nivel === 'grave' && /nota de cidade nova há 15 h/.test(x.texto)));
  assert.ok(a.some((x) => /5 commits/.test(x.texto)));
});

test('nacional parado de madrugada não alerta antes de 8 h', () => {
  assert.equal(avaliar({ ...ok, ultimaNacional: '2026-12-03T08:00:00.000Z' }).length, 0);
  assert.equal(avaliar({ ...ok, ultimaNacional: '2026-12-03T06:00:00.000Z' })[0].nivel, 'atencao');
});

test('disco: atenção em 88%, grave em 95%', () => {
  assert.equal(avaliar({ ...ok, discos: [{ ponto: '/', usoPct: 90, livreGB: 2.7 }] })[0].nivel, 'atencao');
  assert.equal(avaliar({ ...ok, discos: [{ ponto: '/', usoPct: 96, livreGB: 1 }] })[0].nivel, 'grave');
});

test('corretor fora do ar é só atenção (o robô segue sem ele)', () => {
  assert.equal(avaliar({ ...ok, servicos: { ...ok.servicos, languagetool: 'inactive' } })[0].nivel, 'atencao');
});
