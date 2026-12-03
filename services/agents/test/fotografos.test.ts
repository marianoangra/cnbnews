import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cadastrar, decidir, ler, porToken, receberFoto, removerFoto, resumo, usuarioInstagram } from '../src/admin/fotografos.ts';

const AGORA = '2026-12-03T15:00:00.000Z';
function repo() {
  const r = mkdtempSync(join(tmpdir(), 'cnb-fot-'));
  mkdirSync(join(r, 'content', 'cidades', 'lorena'), { recursive: true });
  writeFileSync(join(r, 'content', 'cidades', 'lorena', '_index.md'), '---\ntitle: "Lorena (SP)"\n---\n');
  return { repo: r };
}
const ok = { nome: 'Ana Souza', cidade: 'Lorena SP', contato: '(12) 99999-0000', instagram: '@Ana.Fotos', termo: true };

test('instagram: aceita @, link e usuário; recusa lixo', () => {
  assert.equal(usuarioInstagram('@Ana.Fotos'), 'ana.fotos');
  assert.equal(usuarioInstagram('https://www.instagram.com/ana_fotos/?hl=pt'), 'ana_fotos');
  assert.equal(usuarioInstagram('javascript:alert(1)'), undefined);
  assert.equal(usuarioInstagram(''), undefined);
});

test('cadastro: exige nome completo, contato e termo; nasce pendente e sem link', () => {
  const r = repo();
  assert.throws(() => cadastrar(r, { ...ok, nome: 'Ana' }, AGORA), /nome e sobrenome/);
  assert.throws(() => cadastrar(r, { ...ok, contato: '' }, AGORA), /WhatsApp ou e-mail/);
  assert.throws(() => cadastrar(r, { ...ok, termo: false }, AGORA), /termo/);
  const f = cadastrar(r, { ...ok, nome: 'Ana <b>Souza</b>' }, AGORA);
  assert.equal(f.status, 'pendente');
  assert.equal(f.token, undefined);
  assert.equal(f.instagram, 'ana.fotos');
  assert.ok(!/[<>]/.test(f.nome));
  cadastrar(r, ok, AGORA); // mesmo contato não duplica
  assert.equal(ler(r).length, 1);
});

test('só aprovado tem link; recusar depois corta o link', () => {
  const r = repo();
  const f = cadastrar(r, ok, AGORA);
  assert.equal(porToken(r, 'x'.repeat(32)), undefined);
  const a = decidir(r, f.id, 'aprovar', AGORA);
  assert.ok(a.token && a.token.length >= 30);
  assert.equal(porToken(r, a.token!)?.id, f.id);
  assert.match(resumo(r).aprovados[0].link, /\/fotografos\/\?t=/);
  decidir(r, f.id, 'recusar', AGORA);
  assert.equal(porToken(r, a.token!), undefined);
});

test('envio: recusa link inválido, cidade inexistente, legenda vazia e arquivo que não é imagem', async () => {
  const r = repo();
  const t = decidir(r, cadastrar(r, ok, AGORA).id, 'aprovar', AGORA).token!;
  const lixo = Buffer.alloc(30_000, 7);
  await assert.rejects(receberFoto(r, 'y'.repeat(32), 'lorena', 'Praça central de Lorena', lixo, AGORA), /Link de envio inválido/);
  await assert.rejects(receberFoto(r, t, '../etc', 'Praça central de Lorena', lixo, AGORA), /Cidade não encontrada/);
  await assert.rejects(receberFoto(r, t, 'lorena', 'oi', lixo, AGORA), /legenda/);
  await assert.rejects(receberFoto(r, t, 'lorena', 'Praça central de Lorena', Buffer.alloc(10), AGORA), /tamanho/);
  assert.equal(resumo(r).fotos.length, 0);
});

test('remover: só aceita arquivo de colaborador com nome no formato certo', () => {
  const r = repo();
  assert.throws(() => removerFoto(r, '/fotos/lorena/lorena-01.jpg'), /inválido/);
  assert.throws(() => removerFoto(r, '/fotos/../x/lorena-cabcdef0123.jpg'), /inválido/);
  assert.throws(() => removerFoto(r, '/fotos/lorena/lorena-cabcdef0123.jpg'), /não encontrada/);
});
