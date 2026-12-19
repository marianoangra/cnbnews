import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lerFrontMatter, listarFila, moverParaSite, prepararParaPublicar, recusar, resolverId, urlPublica } from '../src/admin/fila.ts';
import { equipe, producao } from '../src/admin/painel.ts';
import { tokenConfere } from '../src/admin/servidor.ts';

function repoFalso() {
  const repo = mkdtempSync(join(tmpdir(), 'cnb-admin-'));
  const nac = join(repo, 'services', 'agents', 'fila-aprovacao');
  mkdirSync(join(nac, 'colunas'), { recursive: true });
  mkdirSync(join(repo, 'fila-aprovacao', 'cidades', 'pelotas'), { recursive: true });
  mkdirSync(join(repo, 'content', 'noticias'), { recursive: true });
  mkdirSync(join(repo, 'content', 'colunas'), { recursive: true });
  mkdirSync(join(repo, 'content', 'cidades', 'pelotas'), { recursive: true });
  writeFileSync(join(repo, 'content', 'cidades', 'pelotas', '_index.md'), '---\ntitle: "Pelotas (RS)"\n---\n');
  writeFileSync(
    join(nac, '2026-11-26-bolsa-sobe.md'),
    '---\ntitle: "Bolsa sobe 6%"\ndate: 2026-11-26T20:13:39-03:00\ndescription: "Ibovespa"\nfonte: "Agência Brasil"\nscore_sensibilidade: 2\nrequer_aprovacao_humana: true\nmotivos_revisao:\n  - "revisor LLM pediu aprovação humana"\ndraft: false\n---\n\nTexto da bolsa.\n',
  );
  writeFileSync(
    join(nac, 'colunas', '2026-11-27-reserva.md'),
    '---\ntitle: "Reserva"\ndate: 2026-11-27T09:00:00-03:00\ntema: "financas"\nalertas_revisao:\n  - "curta"\n  - "cita versículo"\ndraft: false\n---\n\n## Comece\n\nTexto.\n',
  );
  writeFileSync(
    join(repo, 'fila-aprovacao', 'cidades', 'pelotas', '2026-11-24-pm-apreende.md'),
    '---\ntitle: "PM apreende drogas"\ndate: 2026-11-24T17:10:23-03:00\nscore_sensibilidade: 4\nrequer_aprovacao_humana: true\nmotivos_revisao:\n  - "ocorrência policial"\nretirada_do_site: "2026-11-27 (publicada antes das travas)"\n---\nCorpo.\n',
  );
  return repo;
}

test('lista as três filas com cidade, score e motivos', () => {
  const repo = repoFalso();
  const itens = listarFila({ repo });
  assert.deepEqual(itens.map((i) => i.tipo).sort(), ['cidades', 'colunas', 'nacional']);
  const cid = itens.find((i) => i.tipo === 'cidades')!;
  assert.equal(cid.cidade, 'Pelotas (RS)');
  assert.equal(cid.score, 4);
  assert.deepEqual(cid.motivos, ['ocorrência policial']);
  assert.deepEqual(itens.find((i) => i.tipo === 'colunas')!.motivos, ['curta', 'cita versículo']);
});

test('id só aceita nomes simples (sem sair da fila)', () => {
  const r = { repo: '/x' };
  for (const ruim of ['nacional/../.env', 'nacional/a/b.md', 'cidades/../x/a.md', 'outra/a.md', 'nacional/.env', 'nacional/a.txt', '/etc/passwd']) {
    assert.throws(() => resolverId(r, ruim), /id inválido/, ruim);
  }
  assert.equal(resolverId(r, 'cidades/pelotas/a.md').slug, 'pelotas');
});

test('prepararParaPublicar: data de agora, tira alertas e marcas da fila, registra aprovação', () => {
  const md = '---\ntitle: "X"\ndate: 2026-11-24T17:10:23-03:00\nrequer_aprovacao_humana: true\nalertas_revisao:\n  - "a"\n  - "b"\nretirada_do_site: "y"\ndraft: false\n---\n\nCorpo.\n';
  const out = prepararParaPublicar(md, '2026-11-27T15:00:00Z');
  const { campos, corpo } = lerFrontMatter(out);
  assert.equal(campos.date, '2026-11-27T12:00:00-03:00');
  assert.equal(campos.criado_em, '2026-11-24T17:10:23-03:00');
  assert.equal(campos.requer_aprovacao_humana, 'false');
  assert.equal(campos.aprovado_por, 'Rafael Mariano');
  assert.equal(campos.alertas_revisao, undefined);
  assert.equal(campos.retirada_do_site, undefined);
  assert.equal(campos.draft, 'false');
  assert.equal(corpo.trim(), 'Corpo.');
  assert.throws(() => prepararParaPublicar('sem front matter', '2026-11-27T15:00:00Z'));
  assert.throws(() => prepararParaPublicar('---\ndate: x\n---\nsem título', '2026-11-27T15:00:00Z'), /título/);
});

test('aprovar move pro content certo (com texto editado) e tira da fila', () => {
  const repo = repoFalso();
  const r = moverParaSite({ repo }, 'cidades/pelotas/2026-11-24-pm-apreende.md', undefined, '2026-11-27T15:00:00Z');
  assert.ok(existsSync(join(repo, 'content', 'cidades', 'pelotas', '2026-11-24-pm-apreende.md')));
  assert.equal(r.url, 'https://news.cnbmobile.com/pelotas/2026-11-24-pm-apreende/');
  assert.equal(listarFila({ repo }).some((i) => i.tipo === 'cidades'), false);
  const editado = '---\ntitle: "Bolsa sobe 6% (editado)"\ndate: 2026-11-26T20:13:39-03:00\n---\n\nNovo texto.\n';
  moverParaSite({ repo }, 'nacional/2026-11-26-bolsa-sobe.md', editado, '2026-11-27T15:00:00Z');
  const pub = readFileSync(join(repo, 'content', 'noticias', '2026-11-26-bolsa-sobe.md'), 'utf8');
  assert.match(pub, /Bolsa sobe 6% \(editado\)/);
  assert.match(pub, /Novo texto\./);
  assert.throws(() => moverParaSite({ repo }, 'nacional/2026-11-26-bolsa-sobe.md', undefined, '2026-11-27T15:00:00Z'), /não está mais na fila/);
});

test('recusar esconde da lista mas mantém o arquivo (robô não regera a pauta)', () => {
  const repo = repoFalso();
  recusar({ repo }, 'colunas/2026-11-27-reserva.md', 'tema repetido', '2026-11-27T15:00:00Z');
  assert.equal(listarFila({ repo }).some((i) => i.tipo === 'colunas'), false);
  assert.ok(existsSync(join(repo, 'services', 'agents', 'fila-aprovacao', 'colunas', '2026-11-27-reserva.md')));
});

test('urlPublica de cada tipo', () => {
  assert.equal(urlPublica('nacional', '2026-11-27-a.md'), 'https://news.cnbmobile.com/noticias/2026-11-27-a/');
  assert.equal(urlPublica('colunas', '2026-11-27-b.md'), 'https://news.cnbmobile.com/colunas/2026-11-27-b/');
});

test('produção conta por dia de Brasília e equipe reflete serviço parado', () => {
  const repo = repoFalso();
  writeFileSync(join(repo, 'content', 'noticias', '2026-11-27-x.md'), '---\ntitle: x\n---\n');
  writeFileSync(join(repo, 'content', 'cidades', 'pelotas', '2026-11-27-y.md'), '---\ntitle: y\n---\n');
  const p = producao({ repo }, '2026-11-27T15:00:00Z', 3);
  assert.deepEqual(p.dias, ['2026-11-25', '2026-11-26', '2026-11-27']);
  assert.deepEqual(p.nacional, [0, 0, 1]);
  assert.deepEqual(p.cidades, [0, 0, 1]);
  const setores = equipe(
    { servicos: { ollama: 'active', cidades: 'inactive', nacional: 'active', colunista: 'active' }, pesada: { online: true, modelos: [] }, rapida: { online: false, modelos: [], url: '' } },
    72,
  );
  const todos = setores.flatMap((s) => s.funcionarios);
  assert.equal(todos.find((f) => f.nome === 'Repórter das cidades')!.estado, 'parado');
  assert.equal(todos.find((f) => f.nome === 'Triagem')!.estado, 'reserva');
  // vagas do plano aparecem no organograma, mas nunca como agente em funcionamento
  assert.equal(todos.find((f) => f.nome === 'Designer')!.estado, 'em_montagem');
  assert.equal(todos.find((f) => f.nome === 'Locutor')!.estado, 'aguardando_rig');
});

test('token em tempo constante', () => {
  assert.equal(tokenConfere('abc', 'abc'), true);
  assert.equal(tokenConfere('abd', 'abc'), false);
  assert.equal(tokenConfere('', 'abc'), false);
  assert.equal(tokenConfere('abc', ''), false);
});

test('ao vivo: só com isLiveNow + vídeo; erro de rede segura 10 min e depois cai', async () => {
  const { analisarPaginaLive, criarVigiaAoVivo } = await import('../src/admin/aovivo.ts');
  const live = '<link rel="canonical" href="https://www.youtube.com/watch?v=4t4AQ15yj1M">..."liveBroadcastDetails":{"isLiveNow":true,"startTimestamp":"x"}';
  const fora = '<link rel="canonical" href="https://www.youtube.com/channel/UC8JfkO0NzxMHi-X42lMdEpg">';
  const agendada = '<link rel="canonical" href="https://www.youtube.com/watch?v=4t4AQ15yj1M">"isLiveNow":false,"isUpcoming":true';
  assert.deepEqual(analisarPaginaLive(live), { aoVivo: true, videoId: '4t4AQ15yj1M' });
  assert.deepEqual(analisarPaginaLive(fora), { aoVivo: false });
  assert.deepEqual(analisarPaginaLive(agendada), { aoVivo: false });
  let resposta: string | Error = live;
  const fakeFetch = (async () => {
    if (resposta instanceof Error) throw resposta;
    return new Response(resposta, { status: 200 });
  }) as typeof fetch;
  const v = criarVigiaAoVivo('https://www.youtube.com/@x/live', fakeFetch, () => {});
  const t0 = Date.parse('2026-11-27T15:00:00Z');
  assert.equal((await v.checar(t0)).url, 'https://www.youtube.com/watch?v=4t4AQ15yj1M');
  resposta = new Error('rede');
  assert.equal((await v.checar(t0 + 5 * 60_000)).aoVivo, true); // segura
  assert.equal((await v.checar(t0 + 11 * 60_000)).aoVivo, false); // desiste
  // página "confirme que não é um bot" (canonical "undefined"): erro de leitura, não derruba o "ao vivo"
  resposta = live;
  await v.checar(t0 + 11.5 * 60_000);
  resposta = '<link rel="canonical" href="undefined"><title> - YouTube</title>';
  const b = await v.checar(t0 + 11.8 * 60_000);
  assert.equal(b.aoVivo, true);
  assert.match(b.erro ?? '', /verificação/);
  resposta = fora;
  const s = await v.checar(t0 + 12 * 60_000);
  assert.equal(s.aoVivo, false);
  assert.equal(s.url, 'https://www.youtube.com/@x/live');
});

test('ao vivo pela API oficial: "live" acende, "none"/"upcoming" não; erro da API não vira "fora"', async () => {
  const { analisarRespostaApi, idsDoFeed, criarVigiaAoVivo } = await import('../src/admin/aovivo.ts');
  const feed = '<entry><yt:videoId>56S4lCMqLhw</yt:videoId></entry><entry><yt:videoId>P-I0rWNLq_g</yt:videoId></entry>';
  assert.deepEqual(idsDoFeed(feed), ['56S4lCMqLhw', 'P-I0rWNLq_g']);
  const item = (id: string, c: string) => ({ id, snippet: { liveBroadcastContent: c } });
  assert.deepEqual(analisarRespostaApi({ items: [item('P-I0rWNLq_g', 'none'), item('56S4lCMqLhw', 'live')] }), { aoVivo: true, videoId: '56S4lCMqLhw' });
  assert.deepEqual(analisarRespostaApi({ items: [item('56S4lCMqLhw', 'upcoming'), item('P-I0rWNLq_g', 'none')] }), { aoVivo: false });
  assert.deepEqual(analisarRespostaApi({ items: [] }), { aoVivo: false });
  assert.throws(() => analisarRespostaApi({ error: { code: 403 } }));
  let api: unknown = { items: [item('56S4lCMqLhw', 'live')] };
  let statusApi = 200;
  let feedOk = true;
  const pedidos: string[] = [];
  const fakeFetch = (async (u: string) => {
    pedidos.push(u);
    if (u.includes('feeds/videos.xml')) return feedOk ? new Response(feed, { status: 200 }) : new Response('', { status: 500 });
    return new Response(JSON.stringify(api), { status: statusApi });
  }) as unknown as typeof fetch;
  const v = criarVigiaAoVivo('https://www.youtube.com/@x/live', fakeFetch, () => {}, { chave: 'CHAVE', canalId: 'UCx' });
  const t0 = Date.parse('2026-12-19T12:00:00Z');
  const s1 = await v.checar(t0);
  assert.equal(s1.url, 'https://www.youtube.com/watch?v=56S4lCMqLhw');
  assert.ok(pedidos[0].includes('channel_id=UCx'));
  assert.ok(pedidos[1].includes('id=56S4lCMqLhw,P-I0rWNLq_g') && pedidos[1].includes('key=CHAVE'));
  statusApi = 403; // cota/chave: é erro, não "fora do ar"
  assert.equal((await v.checar(t0 + 2 * 60_000)).aoVivo, true);
  statusApi = 200;
  feedOk = false; // sem feed, consulta o último vídeo visto no ar
  assert.equal((await v.checar(t0 + 4 * 60_000)).aoVivo, true);
  assert.ok(pedidos.at(-1)!.includes('id=56S4lCMqLhw&'));
  api = { items: [item('56S4lCMqLhw', 'none')] }; // YouTube encerrou a live
  const s2 = await v.checar(t0 + 6 * 60_000);
  assert.equal(s2.aoVivo, false);
  assert.equal(s2.url, 'https://www.youtube.com/@x/live');
});

test('urgentes: só urgente/plantão das últimas 24 h; decisão some do aviso; alerta chama a Vercel', async () => {
  const { listarUrgentes, registrarDecisao, dispararAlerta } = await import('../src/admin/urgentes.ts');
  const repo = repoFalso();
  const nd = join(repo, 'content', 'noticias');
  const fm = (t: string, u: string, d: string) => `---\ntitle: "${t}"\ndate: ${d}\nurgencia: "${u}"\n---\n\nx\n`;
  writeFileSync(join(nd, '2026-11-27-chuva.md'), fm('Alerta de chuva no Sul', 'urgente', '2026-11-27T10:00:00-03:00'));
  writeFileSync(join(nd, '2026-11-27-plantao.md'), fm('Plantão', 'plantao', '2026-11-27T11:00:00-03:00'));
  writeFileSync(join(nd, '2026-11-27-normal.md'), fm('Normal', 'normal', '2026-11-27T11:00:00-03:00'));
  writeFileSync(join(nd, '2026-11-25-velha.md'), fm('Velha', 'urgente', '2026-11-25T08:00:00-03:00'));
  const r = { repo };
  const l = listarUrgentes(r, '2026-11-27T15:00:00Z');
  assert.deepEqual(l.map((x) => x.arquivo), ['2026-11-27-plantao.md', '2026-11-27-chuva.md']);
  assert.equal(l[1].url, 'https://news.cnbmobile.com/noticias/2026-11-27-chuva/');
  registrarDecisao(r, '2026-11-27-chuva.md', { acao: 'ignorado', em: 'x' });
  assert.equal(listarUrgentes(r, '2026-11-27T15:00:00Z').find((x) => x.arquivo === '2026-11-27-chuva.md')!.decisao!.acao, 'ignorado');
  assert.throws(() => registrarDecisao(r, '../x.md', { acao: 'ignorado', em: 'x' }));
  await assert.rejects(dispararAlerta('u', {}), /ALERTA_SECRET/);
  let pedido: { url: string; auth: string; body: string } | undefined;
  const falso = (async (url: string, o: RequestInit) => {
    pedido = { url, auth: String((o.headers as Record<string, string>).authorization), body: String(o.body) };
    return new Response(JSON.stringify({ ok: true, enviados: 3 }), { status: 200 });
  }) as unknown as typeof fetch;
  const ok = await dispararAlerta('https://news.cnbmobile.com/noticias/a/', { ALERTA_SECRET: 's3' }, falso);
  assert.equal(ok.enviados, 3);
  assert.equal(pedido!.auth, 'Bearer s3');
  assert.match(pedido!.body, /noticias\/a/);
  const subindo = (async () => new Response('{"erro":"ainda_nao_publicada"}', { status: 409 })) as unknown as typeof fetch;
  await assert.rejects(dispararAlerta('u', { ALERTA_SECRET: 's' }, subindo), /1 minuto/);
});

test('audiência: sem config avisa; com credencial assina JWT e lê o GA4', async () => {
  const { audiencia, jwtAssinado } = await import('../src/admin/audiencia.ts');
  const { generateKeyPairSync, createVerify } = await import('node:crypto');
  assert.deepEqual(await audiencia({}), { configurado: false });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cred = { client_email: 'leitor@x.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const jwt = jwtAssinado(cred, 1000);
  const [c, p, s] = jwt.split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${c}.${p}`).verify(publicKey, Buffer.from(s, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(p, 'base64url').toString()).scope, 'https://www.googleapis.com/auth/analytics.readonly');
  const dir = mkdtempSync(join(tmpdir(), 'ga4-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify(cred));
  const falso = (async (url: string, o: RequestInit) => {
    if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
    const b = JSON.parse(String(o.body));
    if (url.includes('Realtime') && b.dimensions) return new Response(JSON.stringify({ rows: [{ dimensionValues: [{ value: 'Chuva no Sul · CNB News' }], metricValues: [{ value: '4' }] }] }));
    if (url.includes('Realtime')) return new Response(JSON.stringify({ rows: [{ metricValues: [{ value: '7' }] }] }));
    return new Response(JSON.stringify({ rows: [
      { dimensionValues: [{ value: 'hoje' }], metricValues: [{ value: '120' }, { value: '300' }] },
      { dimensionValues: [{ value: 'ontem' }], metricValues: [{ value: '90' }, { value: '210' }] },
      { dimensionValues: [{ value: 'semana' }], metricValues: [{ value: '800' }, { value: '2000' }] },
    ] }));
  }) as unknown as typeof fetch;
  const a = await audiencia({ GA4_PROPERTY_ID: '123', GA4_CREDENCIAIS: join(dir, 'c.json') }, falso, 5e12);
  assert.equal(a.agora, 7);
  assert.deepEqual(a.hoje, { usuarios: 120, visualizacoes: 300 });
  assert.equal(a.paginasAgora![0].pagina, 'Chuva no Sul');
});
