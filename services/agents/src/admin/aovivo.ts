// O botão "CNB News ao vivo" do site só acende quando o canal está transmitindo DE VERDADE.
// A rig olha a página /live do canal a cada 2 min (IP residencial: o YouTube não barra) e o
// site pergunta em /aovivo.json (Vercel → Funnel → servidor.ts). Se a rig cair, o site
// fica no neutro "TV CNB": nunca promete uma live que não está no ar.
//   Ao vivo:     /live tem "isLiveNow":true e o canonical é /watch?v=<id>
//   Fora do ar:  canonical é a página do canal; agendada ("isUpcoming") também NÃO conta.
// 19/12/2026: o YouTube passou a devolver a página "confirme que você não é um bot" para a rig, e a
// leitura da página dizia "fora" com a live NO AR. Com YOUTUBE_API_KEY no .env a checagem usa a API
// oficial (YouTube Data API v3, videos.list = 1 unidade de cota por consulta); sem a chave, vale a página.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CANAL_LIVE_PADRAO = 'https://www.youtube.com/@rafaelmarianobr/live';

// Estado do vigia da TV (services/stream-engine/vigia_tv.py, timer de 2 min como root): ele reinicia o
// transmissor se a live sumir e grava /mnt/hd/tv/vigia.json. O /admin mostra a faixa vermelha com o `alerta`.
export interface VigiaTv {
  aoVivo?: boolean;
  videoId?: string | null;
  foraDesde?: string | null;
  alerta?: string | null;
  ultimoReinicio?: string;
  reinicios?: string[];
  transmissorAtivo?: boolean;
  verificadoEm?: string;
  erro?: string;
}

export function lerVigiaTv(env: NodeJS.ProcessEnv): VigiaTv | null {
  try {
    return JSON.parse(readFileSync(join(env.CNB_TV_DIR || '/mnt/hd/tv', 'vigia.json'), 'utf8')) as VigiaTv;
  } catch {
    return null;
  }
}

export interface StatusAoVivo {
  aoVivo: boolean;
  url: string; // link do botão: o vídeo da live quando no ar, senão /live do canal
  videoId?: string;
  desde?: string; // quando a rig viu a live começar
  verificadoEm?: string;
  erro?: string;
}

export function paginaLegivel(html: string): boolean {
  return /<link rel="canonical" href="https:\/\/www\.youtube\.com\//.test(html);
}

export function analisarPaginaLive(html: string): { aoVivo: boolean; videoId?: string } {
  const aoVivo = /"isLiveNow"\s*:\s*true/.test(html);
  const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/);
  return aoVivo && m ? { aoVivo: true, videoId: m[1] } : { aoVivo: false };
}

export const CANAL_ID_PADRAO = 'UC8JfkO0NzxMHi-X42lMdEpg';

// Vídeos mais recentes do canal (feed público, sem chave). A live em andamento aparece aqui.
export function idsDoFeed(xml: string, max = 5): string[] {
  return [...xml.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].map((m) => m[1]).slice(0, max);
}

// Resposta de videos.list (part=snippet): no ar = liveBroadcastContent "live"; "upcoming" e "none" não contam.
export function analisarRespostaApi(json: unknown): { aoVivo: boolean; videoId?: string } {
  const itens = (json as { items?: { id?: string; snippet?: { liveBroadcastContent?: string } }[] })?.items;
  if (!Array.isArray(itens)) throw new Error('API do YouTube: resposta sem "items"');
  const noAr = itens.find((i) => i?.snippet?.liveBroadcastContent === 'live' && typeof i.id === 'string');
  return noAr ? { aoVivo: true, videoId: noAr.id } : { aoVivo: false };
}

export interface ApiYoutube {
  chave: string;
  canalId?: string;
}

// `idConhecido` = último vídeo visto no ar: garante a consulta mesmo se o feed falhar ou atrasar.
export async function verificarAoVivoApi(api: ApiYoutube, fetchImpl: typeof fetch = fetch, idConhecido?: string): Promise<{ aoVivo: boolean; videoId?: string }> {
  const ids = new Set<string>(idConhecido ? [idConhecido] : []);
  try {
    const f = await fetchImpl(`https://www.youtube.com/feeds/videos.xml?channel_id=${api.canalId || CANAL_ID_PADRAO}`, { signal: AbortSignal.timeout(15_000) });
    if (f.ok) for (const id of idsDoFeed(await f.text())) ids.add(id);
  } catch {
    /* sem feed: segue só com o id conhecido */
  }
  if (!ids.size) throw new Error('YouTube: feed do canal indisponível e nenhum vídeo conhecido');
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${[...ids].join(',')}&key=${encodeURIComponent(api.chave)}`;
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`API do YouTube HTTP ${r.status}`);
  return analisarRespostaApi(await r.json());
}

export async function verificarAoVivo(urlLive: string, fetchImpl: typeof fetch = fetch): Promise<{ aoVivo: boolean; videoId?: string }> {
  const r = await fetchImpl(urlLive, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      'Accept-Language': 'pt-BR,pt;q=0.9',
      Cookie: 'CONSENT=YES+1',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`YouTube HTTP ${r.status}`);
  const html = await r.text();
  // Página "confirme que você não é um bot" vem sem canonical válido: é ERRO de leitura, não "fora do ar".
  if (!paginaLegivel(html)) throw new Error('YouTube devolveu página de verificação (sem dados do canal)');
  return analisarPaginaLive(html);
}

// Guarda o estado e só registra mudança (entrou/saiu do ar). Erro de rede NÃO derruba um "ao vivo"
// confirmado na hora: mantém por até 10 min e depois cai para o neutro.
export function criarVigiaAoVivo(urlLive = CANAL_LIVE_PADRAO, fetchImpl: typeof fetch = fetch, log: (m: string) => void = console.log, api?: ApiYoutube) {
  let st: StatusAoVivo = { aoVivo: false, url: urlLive };
  let ultimoOk = 0;
  let ultimoId: string | undefined;
  async function checar(agora = Date.now()): Promise<StatusAoVivo> {
    try {
      const r = api?.chave ? await verificarAoVivoApi(api, fetchImpl, ultimoId) : await verificarAoVivo(urlLive, fetchImpl);
      if (r.videoId) ultimoId = r.videoId;
      ultimoOk = agora;
      const iso = new Date(agora).toISOString();
      if (r.aoVivo !== st.aoVivo) log(`[aovivo] ${r.aoVivo ? 'ENTROU no ar' : 'saiu do ar'}${r.videoId ? ' · ' + r.videoId : ''}`);
      st = r.aoVivo
        ? { aoVivo: true, videoId: r.videoId, url: `https://www.youtube.com/watch?v=${r.videoId}`, desde: st.aoVivo ? st.desde : iso, verificadoEm: iso }
        : { aoVivo: false, url: urlLive, verificadoEm: iso };
    } catch (e) {
      const erro = e instanceof Error ? e.message : String(e);
      if (st.aoVivo && agora - ultimoOk > 10 * 60_000) st = { aoVivo: false, url: urlLive, erro };
      else st = { ...st, erro };
    }
    return st;
  }
  return { checar, status: () => st };
}
