"""Reel de serviço diário do Instagram @cnbnewstv, narrado com a voz clonada do Rafael (HeyGen). Roda na rig.

    python3 scripts/reel_ig.py propor [--n 1] [--seco]   # timer cnbnews-reel: escolhe a pauta do dia e escreve o roteiro
    python3 scripts/reel_ig.py aprovar <id>              # o /admin chama: grava no HeyGen, monta e posta
    python3 scripts/reel_ig.py produzir <id>             # só grava e monta (teste; não posta)
    python3 scripts/reel_ig.py postar <id> [--quando 2026-11-28T20:00]   # só posta (ou agenda) um reel já montado

NADA vai ao ar sem o Rafael aprovar no /admin (aba Reels): é a voz dele dizendo a notícia.
Fluxo: propor → fila-aprovacao/reels/<id>/proposta.json (estado "proposta") → Rafael edita/aprova →
"aprovado" → "gravando" (HeyGen) → "montando" → "postando" (Zernio) → "postado" | "erro" | "recusado".
O HeyGen só é chamado depois da aprovação (proposta recusada não custa nada).

Pauta: matéria com texto completo (Agência Brasil ou página oficial de prefeitura, >= 150 palavras),
das últimas 30 h, que ajuda o público a fazer algo (prazo, inscrição, resultado, vacina, interdição...).
Polícia nunca. Roteiro: qwen3:4b, só fatos do texto; número que não está na matéria vira alerta.

Voz: os clones do Rafael são do motor antigo do HeyGen e não servem no TTS v3, então o áudio sai de um vídeo
de avatar (Avatar III, ~US$ 0,01/s, ~US$ 0,30 por reel) e só o áudio é usado. Escolhas do Rafael em 28/11/2026:
voz B (29965bf4...), formato "só voz" (foto de arquivo + legenda, sem o rosto).

.env (services/agents/.env): HEYGEN_API_KEY, ZERNIO_API_KEY, ZERNIO_IG_CONTA, OLLAMA_ENDPOINT/OLLAMA_MODEL.
Opcionais: HEYGEN_VOZ, HEYGEN_AVATAR.
"""
import argparse, datetime, json, os, re, subprocess, sys, time, unicodedata, urllib.error, urllib.request

AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, AQUI)
import carrossel_ig as C  # noqa: E402
import postar_ig as P  # noqa: E402
import reel_montar as M  # noqa: E402

RAIZ = C.RAIZ
FILA = os.path.join(RAIZ, "fila-aprovacao", "reels")
BRT = C.BRT
HEYGEN = "https://api.heygen.com"
VOZ_PADRAO = "29965bf419ca49a49ef8a723b73619e1"      # voz B (escolha do Rafael)
AVATAR_PADRAO = "d1e459916d864e05be79f5e76cdf2c57"   # look "casa, camiseta preta" (o outro tem marca Juice)
CTA = "Manda esse vídeo pra quem precisa saber. Mais notícias no link da bio. CNB News."
SERVICO = re.compile(
    r"inscri|prazo|vaga|resultado|calend[aá]rio|vacin|gratuit|benef[ií]cio|pagamento|saque|interdi|bloquei|"
    r"come[çc]a|abre |abertas?|alerta|aviso|hor[aá]rio|consulta|cadastr|concurso|matr[ií]cula|enem|inss|bolsa fam|"
    r"ipva|iptu|pix|golpe|chuva|calor|frio|abastecimento|falta d|tarifa|[oô]nibus|metr[oô]|trem|barca|rodovia|"
    r"mutir[aã]o|feira|emprego|curso|campanha|exame|atendimento|documento|cnh|rg\b|t[ií]tulo de eleitor|reajuste|"
    r"restitui|imposto|desconto|multa|regra|mudan[çc]a|novo prazo|libera|suspens|retorna|volta a", re.I)
FORA = re.compile(r"pol[ií]cia|pres[oa]s?\b|pris[aã]o|crime|homic|assassin|tiroteio|baleado|estupro|tr[aá]fico|morte|morre|"
                  r"acidente|v[ií]tima|investiga|den[uú]ncia|stf|elei[çc][aã]o|candidat|partido", re.I)


# ---------- util ----------
def env():
    e = P.ler_env()
    p = os.path.join(RAIZ, "services", "agents", ".env")
    if os.path.exists(p):
        for l in open(p, encoding="utf-8"):
            if "=" in l and not l.lstrip().startswith("#"):
                k, v = l.rstrip("\n").split("=", 1)
                e.setdefault(k.strip(), v.strip().strip('"'))
    e.update({k: v for k, v in os.environ.items() if k.startswith(("HEYGEN_", "OLLAMA_"))})
    return e


def agora():
    return datetime.datetime.now(BRT)


def pasta(id_):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{2,90}", id_ or ""):
        raise SystemExit("id inválido")
    return os.path.join(FILA, id_)


def ler(id_):
    return json.load(open(os.path.join(pasta(id_), "proposta.json"), encoding="utf-8"))


def gravar(p):
    d = pasta(p["id"])
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, "proposta.json.tmp")
    json.dump(p, open(tmp, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    os.replace(tmp, os.path.join(d, "proposta.json"))


def marcar(p, estado, msg=""):
    p["estado"], p["msg"], p["estado_em"] = estado, msg, agora().isoformat(timespec="seconds")
    gravar(p)
    print(f"[reel] {p['id']}: {estado} {msg}", flush=True)


def sem_acento(s):
    return unicodedata.normalize("NFD", s).encode("ascii", "ignore").decode().lower()


# ---------- pauta ----------
def arquivo_local(item):
    """URL do índice → .md no checkout (nacional: /noticias/<slug>/; cidade: news.../<s>/<slug>/)."""
    slug = item["u"].rstrip("/").rsplit("/", 1)[-1]
    if item["c"] == "Brasil":
        c = os.path.join(RAIZ, "content", "noticias", slug + ".md")
    else:
        c = os.path.join(RAIZ, "content", "cidades", item["s"], slug + ".md")
    return c if os.path.exists(c) else None


def ler_md(c):
    t = open(c, encoding="utf-8").read()
    m = re.match(r"^---\r?\n(.*?)\r?\n---\r?\n?(.*)$", t, re.S)
    fm, corpo = (m.group(1), m.group(2)) if m else ("", t)
    campos = {}
    for l in fm.splitlines():
        kv = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", l)
        if kv:
            v = kv.group(2).strip()
            campos[kv.group(1)] = v[1:-1] if len(v) > 1 and v[0] == v[-1] == '"' else v
    corpo = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", corpo)          # links → texto
    corpo = re.sub(r"[*_#>`]", "", corpo)
    corpo = "\n".join(l for l in corpo.splitlines() if not re.match(r"\s*(Com informações|A informação é de|Leia a matéria)", l))
    return campos, corpo.strip()


def vistos():
    p = os.path.join(FILA, "vistos.json")
    return json.load(open(p, encoding="utf-8")) if os.path.exists(p) else {}


def candidatos(itens, n):
    limite = agora() - datetime.timedelta(hours=30)
    ja = vistos()
    out = []
    for i in itens:
        if i.get("ed") in C.FORA or i.get("e") in ("Polícia", "Coluna") or i["u"] in ja:
            continue
        if datetime.datetime.fromisoformat(i["dt"]) < limite:
            continue
        c = arquivo_local(i)
        if not c:
            continue
        campos, corpo = ler_md(c)
        palavras = len(corpo.split())
        if palavras < 150 or FORA.search(i["t"] + " " + i.get("d", "")):
            continue
        pontos = len(SERVICO.findall(i["t"] + " " + i.get("d", ""))) * 3 + len(SERVICO.findall(corpo[:1500]))
        if pontos < 3:
            continue
        out.append((pontos, i, campos, corpo))
    # Nacional primeiro, sempre (pedido do Rafael, 30/11/2026: alcança o país todo); cidade só completa a leva.
    out.sort(key=lambda x: (x[1]["c"] != "Brasil", -x[0]))
    return out[:n]


# ---------- roteiro (Ollama) ----------
SISTEMA = (
    "Você escreve roteiros de reels de NOTÍCIA DE SERVIÇO para a CNB News, narrados em primeira pessoa do plural pela voz do editor. "
    "Português do Brasil, linguagem falada, frases curtas, sem gíria forçada. Use SOMENTE fatos que estão no texto da matéria. "
    "Nunca invente número, data, horário, nome, telefone, endereço ou site. Se o texto não diz, não fale. "
    "Escreva números como na matéria (ex.: 15 de dezembro, R$ 200). Sem emojis, sem hashtags. Responda só com JSON."
)
MOLDE = (
    'Matéria (fonte: {fonte}{onde}):\nTÍTULO: {titulo}\nLINHA FINA: {fina}\nTEXTO:\n{corpo}\n\n'
    'Escreva o JSON com:\n'
    '"gancho": 1 frase de 4 a 9 palavras que prende quem é afetado (pode ser pergunta). Ex.: "Vai pegar a barca esta semana?"\n'
    '"corpo": 3 ou 4 frases curtas com o essencial para a pessoa agir: o que muda, quando, onde, como fazer. No máximo 60 palavras.\n'
    '"manchete": a manchete da tela, até 60 caracteres, informativa, sem clickbait.\n'
    '"util": true se a notícia ajuda o público a fazer algo ou se preparar; false se é só institucional.'
)


def ollama(e, prompt):
    url = (e.get("OLLAMA_HEAVY_URL") or e.get("OLLAMA_ENDPOINT") or "http://127.0.0.1:11434").rstrip("/") + "/api/generate"
    corpo = {"model": e.get("OLLAMA_HEAVY_MODEL") or e.get("OLLAMA_MODEL") or "qwen3:4b", "system": SISTEMA, "prompt": prompt,
             "format": "json", "stream": False, "think": False, "keep_alive": -1,
             "options": {"temperature": 0.3, "num_ctx": int(e.get("OLLAMA_NUM_CTX") or 4096)}}
    h = {"Content-Type": "application/json"}
    if e.get("OLLAMA_TOKEN"):
        h["Authorization"] = "Bearer " + e["OLLAMA_TOKEN"]
    r = urllib.request.urlopen(urllib.request.Request(url, data=json.dumps(corpo).encode(), headers=h), timeout=600)
    return json.loads(json.load(r)["response"])


def numeros(t):
    return set(re.findall(r"\d+(?:[.,]\d+)*", t))


MESES = {m: k for k, m in enumerate(["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro",
                                     "outubro", "novembro", "dezembro"], 1)}


def datas(t, hoje):
    """Datas citadas no texto (27/11, 7 de dezembro), no ano corrente; virada de ano: mês < mês atual - 6 = ano que vem."""
    out = []
    for d, m, a in re.findall(r"\b(\d{1,2})/(\d{1,2})(?:/(\d{4}))?\b", t):
        out.append((int(d), int(m), a))
    for d, m, a in re.findall(r"\b(\d{1,2})o? de (" + "|".join(MESES) + r")(?: de (\d{4}))?\b", sem_acento(t)):
        out.append((int(d), MESES[m], a))
    res = []
    for d, m, a in out:
        try:
            ano = int(a) if a else hoje.year + (1 if m < hoje.month - 6 else 0)
            res.append(datetime.date(ano, m, d))
        except ValueError:
            pass
    return res


def data_vencida(roteiro, hoje):
    """True se o roteiro só cita datas que já passaram (evento de ontem não vira reel)."""
    ds = datas(roteiro, hoje)
    return bool(ds) and max(ds) < hoje


def checar(roteiro, fonte_txt):
    alertas = []
    if re.search(r"\b(hoje|amanh[aã]|ontem|nesta (segunda|ter[cç]a|quarta|quinta|sexta)|neste (s[aá]bado|domingo))\b", roteiro, re.I):
        alertas.append("fala em 'hoje/amanhã/neste dia': confira se ainda vale quando o reel sair")
    fora = sorted(numeros(roteiro) - numeros(fonte_txt))
    if fora:
        alertas.append("número que não está na matéria: " + ", ".join(fora))
    palavras = len(roteiro.split())
    if palavras > 95:
        alertas.append(f"roteiro longo ({palavras} palavras; o ideal é até 90)")
    if re.search(r"https?://|www\.|\.com", roteiro):
        alertas.append("roteiro cita site: confira se é o da fonte")
    return alertas


def legenda_post(p):
    linhas = [f"📢 {p['titulo']}", ""]
    if p.get("descricao"):
        linhas += [p["descricao"], ""]
    linhas += ["📲 Manda pra quem precisa saber!", "", f"Fonte: {p['fonte']}. Matéria completa no link da bio: news.cnbmobile.com"]
    if p.get("credito"):
        linhas += ["", p["credito"][0].upper() + p["credito"][1:] + " (Wikimedia Commons)."]
    linhas += ["Narração com voz gerada por IA (voz de Rafael Mariano, editor-chefe).", ""]
    tags = ["#cnbnews", "#noticias", "#servico"]
    if p["cidade"] != "Brasil":
        tags.insert(0, "#" + re.sub(r"[^a-z0-9]", "", sem_acento(p["cidade"])))
    linhas.append(" ".join(tags))
    return "\n".join(linhas)


def propor(n, seco):
    e = env()
    os.makedirs(FILA, exist_ok=True)
    cands = candidatos(C.carregar_indice(None), n)
    if not cands:
        print("[reel] nenhuma pauta de serviço com texto completo nas últimas 30 h")
        return 0
    ja = vistos()
    for pontos, i, campos, corpo in cands:
        onde = "" if i["c"] == "Brasil" else f", cidade: {i['c']}"
        try:
            r = ollama(e, MOLDE.format(fonte=campos.get("fonte", "?"), onde=onde, titulo=i["t"], fina=i.get("d", ""), corpo=corpo[:3500]))
        except Exception as x:
            print(f"[reel] Ollama falhou em {i['t'][:60]}: {x}")
            continue
        gancho, corpo_r, manchete = str(r.get("gancho", "")).strip(), str(r.get("corpo", "")).strip(), str(r.get("manchete", "")).strip()
        if not gancho or not corpo_r:
            print(f"[reel] roteiro vazio: {i['t'][:60]}")
            continue
        roteiro = f"{gancho} {corpo_r} {CTA}"
        if data_vencida(gancho + " " + corpo_r + " " + i["t"], agora().date()):
            print(f"[reel] data já passou, fora: {i['t'][:70]}")
            ja[i["u"]] = agora().strftime("%Y-%m-%d")
            continue
        f = C.foto_de(i)
        fonte_txt = " ".join([i["t"], i.get("d", ""), corpo])
        alertas = checar(gancho + " " + corpo_r, fonte_txt)
        if r.get("util") is False:
            alertas.append("o modelo achou a notícia pouco útil para o público")
        if not f:
            alertas.append("sem foto no banco: o reel sai com fundo da marca")
        data = agora().strftime("%Y-%m-%d")
        slug = re.sub(r"[^a-z0-9]+", "-", sem_acento(i["t"]))[:50].strip("-")
        p = {
            "id": f"{data}-{slug}", "criado_em": agora().isoformat(timespec="seconds"), "pontos": pontos,
            "titulo": i["t"], "descricao": i.get("d", ""), "url": i["u"], "cidade": i["c"], "slug_cidade": i["s"],
            "editoria": i.get("e", ""), "fonte": campos.get("fonte", ""), "fonte_url": campos.get("fonte_url", ""),
            "chip": ("BRASIL" if i["c"] == "Brasil" else i["c"].upper()) + (" · " + i["e"].upper() if i.get("e") and i["e"] not in ("Brasil", "Cidade") else ""),
            "manchete": (manchete or i["t"])[:70], "roteiro": roteiro, "alertas": alertas,
            "foto": f["arquivo"] if f else "", "credito": f"foto de arquivo · {f['autor']}" + (f" ({f['licenca']})" if f.get("licenca") else "") if f else "",
        }
        p["legenda"] = legenda_post(p)
        print(json.dumps({k: p[k] for k in ("id", "manchete", "roteiro", "alertas")}, ensure_ascii=False, indent=1))
        if seco:
            continue
        p["estado"], p["msg"], p["estado_em"] = "proposta", "", p["criado_em"]
        gravar(p)
        ja[i["u"]] = data
    if not seco:
        corte = (agora() - datetime.timedelta(days=10)).strftime("%Y-%m-%d")
        ja = {u: d for u, d in ja.items() if d >= corte}
        json.dump(ja, open(os.path.join(FILA, "vistos.json"), "w", encoding="utf-8"), indent=1)
        limpar_antigas()
    return 0


def limpar_antigas():
    """Propostas não aprovadas somem em 3 dias; vídeos de reels postados, em 7 (o post fica no Instagram)."""
    lim_prop, lim_mp4 = agora() - datetime.timedelta(days=3), agora() - datetime.timedelta(days=7)
    for nome in os.listdir(FILA):
        arq = os.path.join(FILA, nome, "proposta.json")
        if not os.path.exists(arq):
            continue
        p = json.load(open(arq, encoding="utf-8"))
        criado = datetime.datetime.fromisoformat(p["criado_em"])
        if p["estado"] in ("proposta", "recusado") and criado < lim_prop:
            p["estado"] = "expirado"
            json.dump(p, open(arq, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        if criado < lim_mp4:
            for f in ("voz.mp4", "reel.mp4"):
                c = os.path.join(FILA, nome, f)
                if os.path.exists(c):
                    os.remove(c)


# ---------- HeyGen ----------
def heygen(e, metodo, caminho, corpo=None):
    chave = e.get("HEYGEN_API_KEY")
    if not chave:
        raise RuntimeError("falta HEYGEN_API_KEY no services/agents/.env")
    req = urllib.request.Request(HEYGEN + caminho, method=metodo, data=json.dumps(corpo).encode() if corpo is not None else None,
                                 headers={"X-Api-Key": chave, "Content-Type": "application/json"})
    try:
        return json.load(urllib.request.urlopen(req, timeout=120))["data"]
    except urllib.error.HTTPError as x:
        raise RuntimeError(f"HeyGen {x.code}: {x.read().decode('utf-8', 'replace')[:300]}")


def gravar_voz(e, p, destino):
    """Vídeo de avatar 9:16 com a voz clonada; só o áudio é usado. Espera até 20 min."""
    if os.path.exists(destino) and p.get("voz_de") == p["roteiro"]:
        return  # já gravado com este texto (reprocessar não paga de novo)
    texto = " ".join(p["roteiro"].split())
    d = heygen(e, "POST", "/v3/videos", {
        "type": "avatar", "avatar_id": e.get("HEYGEN_AVATAR") or AVATAR_PADRAO, "voice_id": e.get("HEYGEN_VOZ") or VOZ_PADRAO,
        "script": texto, "aspect_ratio": "9:16", "resolution": "720p", "engine": {"type": "avatar_iii"}, "title": "CNB reel " + p["id"],
    })
    vid = d["video_id"]
    p["heygen_video"] = vid
    gravar(p)
    fim = time.time() + 1200
    while time.time() < fim:
        time.sleep(15)
        s = heygen(e, "GET", f"/v3/videos/{vid}")
        if s["status"] == "completed":
            urllib.request.urlretrieve(s["video_url"], destino + ".tmp")
            os.replace(destino + ".tmp", destino)
            p["voz_de"], p["voz_duracao"] = p["roteiro"], s.get("duration")
            gravar(p)
            return
        if s["status"] == "failed":
            raise RuntimeError(f"HeyGen falhou: {s.get('failure_message') or s.get('failure_code')}")
    raise RuntimeError("HeyGen demorou mais de 20 min")


def fundo_marca(destino):
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (1080, 1920), (24, 26, 32))
    ImageDraw.Draw(img).text((120, 560), "CNB", font=M.fonte(420), fill=(40, 30, 36))
    img.save(destino, "JPEG", quality=90)


def produzir(id_):
    e, p = env(), ler(id_)
    d = pasta(id_)
    try:
        marcar(p, "gravando", "gravando a narração no HeyGen")
        gravar_voz(e, p, os.path.join(d, "voz.mp4"))
        marcar(p, "montando", "montando o vídeo")
        foto = os.path.join(RAIZ, "static", p["foto"].lstrip("/")) if p.get("foto") else ""
        if not foto or not os.path.exists(foto):
            foto = os.path.join(d, "fundo.jpg")
            fundo_marca(foto)
        r = M.montar(os.path.join(d, "voz.mp4"), p["roteiro"], p["manchete"], p["chip"], foto, os.path.join(d, "reel.mp4"), p.get("credito", ""))
        p["duracao"] = r["duracao"]
        marcar(p, "pronto", f"reel de {r['duracao']} s montado")
        return p
    except Exception as x:
        marcar(p, "erro", str(x)[:300])
        raise


def postar(id_, quando=None):
    """quando = "AAAA-MM-DDTHH:MM" no horário de Brasília (agenda no Zernio); sem ele, publica na hora."""
    e, p = env(), ler(id_)
    if p.get("post_id"):
        print("[reel] já postado:", p["post_id"])
        return p
    chave, conta = e.get("ZERNIO_API_KEY"), e.get("ZERNIO_IG_CONTA")
    if not chave or not conta:
        raise SystemExit("faltam ZERNIO_API_KEY e/ou ZERNIO_IG_CONTA no services/agents/.env")
    video = os.path.join(pasta(id_), "reel.mp4")
    try:
        marcar(p, "postando", "enviando para o Instagram")
        pre = P.chamar("POST", "/media/presign", chave, {"filename": id_ + ".mp4", "contentType": "video/mp4"})
        put = urllib.request.Request(pre["uploadUrl"], method="PUT", data=open(video, "rb").read(), headers={"Content-Type": "video/mp4"})
        urllib.request.urlopen(put, timeout=300).read()
        r = P.chamar("POST", "/posts", chave, {
            "content": p["legenda"],
            "mediaItems": [{"type": "video", "url": pre["publicUrl"]}],
            **({"scheduledFor": quando + ":00" if len(quando) == 16 else quando, "timezone": "America/Sao_Paulo"} if quando else {"publishNow": True}),
            "platforms": [{"platform": "instagram", "accountId": conta}]
                         # Facebook (05/12/2026): reel com o rótulo de IA da Meta, porque a narração é voz gerada
                         + ([{"platform": "facebook", "accountId": e["ZERNIO_FB_CONTA"],
                              "platformSpecificData": {"contentType": "reel", "isAiGenerated": True}}]
                            if e.get("ZERNIO_FB_CONTA") else []),
        }, {"Idempotency-Key": "cnb-ig-reel-" + id_})
        post = r.get("post", r)
        p["post_id"] = post.get("_id") or post.get("id")
        if quando:
            p["agendado_para"] = quando
        marcar(p, "postado", (f"agendado para {quando.replace('T', ' às ')} (Brasília)" if quando else "publicado") + f" · post {p['post_id']} ({post.get('status', '?')})")
        return p
    except SystemExit as x:
        marcar(p, "erro", str(x)[:300])
        raise
    except Exception as x:
        marcar(p, "erro", str(x)[:300])
        raise


def aprovar(id_):
    p = ler(id_)
    if p["estado"] not in ("aprovado", "erro", "pronto"):
        raise SystemExit(f"estado {p['estado']}: nada a fazer")
    if not os.path.exists(os.path.join(pasta(id_), "reel.mp4")) or p.get("voz_de") != p["roteiro"] or p["estado"] != "pronto":
        produzir(id_)
    postar(id_)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("acao", choices=["propor", "aprovar", "produzir", "postar"])
    ap.add_argument("id", nargs="?")
    ap.add_argument("--n", type=int, default=1)  # o timer cnbnews-reel roda com --n 4 desde 30/11/2026 (1 + 3 nacionais a mais, pedido do Rafael)
    ap.add_argument("--quando", help="só com postar: agenda para AAAA-MM-DDTHH:MM (Brasília)")
    ap.add_argument("--seco", action="store_true")
    a = ap.parse_args()
    if a.acao == "propor":
        return propor(a.n, a.seco)
    if not a.id:
        raise SystemExit("falta o id")
    if a.acao == "postar":
        postar(a.id, a.quando)
    else:
        {"aprovar": aprovar, "produzir": produzir}[a.acao](a.id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
