"""Card de notícia única no Instagram @cnbnewstv (feed 1080x1350 + story 1080x1920), pelo Zernio.
Pedido do Rafael em 05/12/2026: 4 por dia (8h, 12h, 15h e 18h BRT, timer cnbnews-card-ig.timer na rig),
além do carrossel "Resumo do dia" das 19h (postar_ig.py).

    python3 scripts/card_ig.py            # escolhe, desenha e posta (feed + story; + Facebook se houver conta)
    python3 scripts/card_ig.py --seco     # só escolhe e desenha, mostra a legenda, não posta

Regras (as mesmas do carrossel e do site):
  - Polícia e coluna nunca entram (ECA e presunção de inocência).
  - Só notícia das últimas 12 h que ainda não virou card (card-ig/postados.json, fora do git).
  - Nacional primeiro; cidade só quando não há nacional nova. Notícia com foto do banco ganha da sem foto.
  - Foto só do banco de fotos livres, com "foto de arquivo" e crédito no card e na legenda.
Story não leva legenda nem figurinha de link pela API: o card do story manda para o link da bio.
Facebook: com ZERNIO_FB_CONTA no services/agents/.env, o mesmo post do feed sai também na página.
"""
import argparse, datetime, json, os, sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import carrossel_ig as cr  # noqa: E402
import postar_ig as pi  # noqa: E402
from cartoes_og import VERMELHO, PRETO, BRANCO, CINZA, fonte, selo, cobrir  # noqa: E402

PASTA = os.path.join(cr.RAIZ, "card-ig")
ESTADO = os.path.join(PASTA, "postados.json")
JANELA_H = 12


def ja_postados():
    try:
        return set(json.load(open(ESTADO, encoding="utf-8")))
    except (FileNotFoundError, ValueError):
        return set()


def escolher(itens, agora, postados):
    """Devolve a notícia do card, ou None. O índice vem do mais recente para o mais antigo."""
    limite = agora - datetime.timedelta(hours=JANELA_H)
    candidatos = []
    for i in itens:
        if i.get("ed") in cr.FORA or i.get("e") in ("Polícia", "Coluna"):
            continue
        if i["u"] in postados or datetime.datetime.fromisoformat(i["dt"]) < limite:
            continue
        if len(i.get("t", "")) < 25:
            continue
        candidatos.append(i)
    if not candidatos:
        return None
    # nacional > cidade; com foto > sem foto; descrição maior (nota mais completa) > menor; depois a mais recente
    def chave(par):
        k, i = par
        return (i["c"] != "Brasil", cr.foto_de(i) is None, len(i.get("d") or "") < 80, k)
    return min(enumerate(candidatos), key=chave)[1]


def rotulo(item):
    return (item["c"] if item["c"] != "Brasil" else cr.NOMES.get(item.get("cat") or "", "Brasil")).upper()


def desenhar(item, larg, alt, alto_foto, tam_tit, story):
    img = Image.new("RGB", (larg, alt), PRETO)
    d = ImageDraw.Draw(img)
    f = cr.foto_de(item)
    if f:
        img.paste(cobrir(Image.open(f["caminho"]).convert("RGB"), larg, alto_foto), (0, 0))
    else:  # bloco da marca, como no site
        d.rectangle([0, 0, larg, alto_foto], fill=(24, 26, 32))
        d.text((larg - 640, alto_foto - 260), "CNB", font=fonte(300), fill=(40, 30, 36))
    d.rectangle([0, 0, larg, 12], fill=VERMELHO)
    rot = rotulo(item)
    fr = fonte(34)
    tb = d.textbbox((0, 0), rot, font=fr)
    d.rounded_rectangle([60, alto_foto - 40, 60 + tb[2] - tb[0] + 36, alto_foto + 30], radius=6, fill=VERMELHO)
    d.text((78 - tb[0], alto_foto - 23 - tb[1]), rot, font=fr, fill=BRANCO)
    y = alto_foto + 70
    ft = fonte(tam_tit)
    for l in cr.quebrar(d, item["t"], ft, larg - 120, 4):
        d.text((60, y), l, font=ft, fill=BRANCO)
        y += int(tam_tit * 1.2)
    y += 16
    fim_texto = alt - (330 if story else 170)
    if item.get("d"):
        for l in cr.quebrar(d, item["d"], fonte(34, 450), larg - 120, 4):
            if y > fim_texto - 46:
                break
            d.text((60, y), l, font=fonte(34, 450), fill=CINZA)
            y += 46
    if story:
        d.rounded_rectangle([60, alt - 300, larg - 60, alt - 190], radius=14, fill=VERMELHO)
        chamada = "Matéria completa no link da bio"
        fc = fonte(44)
        d.text(((larg - d.textlength(chamada, font=fc)) / 2, alt - 275), chamada, font=fc, fill=BRANCO)
    d.text((60, alt - 90), "news.cnbmobile.com", font=fonte(32, 700), fill=BRANCO)
    if f:
        cred = f"foto de arquivo · {f['autor']}" + (f" ({f['licenca']})" if f.get("licenca") else "")
        fc = fonte(24, 500)
        while d.textlength(cred, font=fc) > larg - 120:
            cred = cred[:-2]
        d.text((60, alt - 140 if not story else alt - 360), cred, font=fc, fill=(150, 154, 163))
    return img, f


def legenda(item, f):
    linhas = [("📢 " if item["c"] == "Brasil" else f"📍 {item['c']} · ") + item["t"]]
    if item.get("d"):
        linhas += ["", item["d"].rstrip("…").rstrip() + ("…" if item["d"].endswith("…") else "")]
    linhas += ["", "Matéria completa, com a fonte, no link da bio: news.cnbmobile.com"]
    if f:
        linhas += ["", f"Foto de arquivo: {f['autor']}" + (f" ({f['licenca']})" if f.get("licenca") else "") + ", Wikimedia Commons."]
    tag = "#" + item["s"].replace("-", "") if item["c"] != "Brasil" and item.get("s") else "#brasil"
    linhas += ["", f"#noticias {tag} #cnbnews"]
    return "\n".join(linhas)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seco", action="store_true")
    ap.add_argument("--busca")
    a = ap.parse_args()
    agora = datetime.datetime.now(cr.BRT)
    postados = ja_postados()
    item = escolher(cr.carregar_indice(a.busca), agora, postados)
    if not item:
        print("nenhuma notícia nova nas últimas 12 h: sem card agora")
        return 0
    marca = agora.strftime("%Y-%m-%d-%H")
    pasta = os.path.join(PASTA, marca)
    os.makedirs(pasta, exist_ok=True)
    feed, f = desenhar(item, 1080, 1350, 700, 62, story=False)
    story, _ = desenhar(item, 1080, 1920, 900, 70, story=True)
    cf, cs = os.path.join(pasta, "feed.jpg"), os.path.join(pasta, "story.jpg")
    feed.save(cf, "JPEG", quality=88, optimize=True, progressive=True)
    story.save(cs, "JPEG", quality=88, optimize=True, progressive=True)
    texto = legenda(item, f)
    json.dump(item, open(os.path.join(pasta, "item.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(item["u"])
    if a.seco:
        print(texto)
        print(pasta)
        return 0
    if os.path.exists(os.path.join(pasta, "postado.json")):
        print("já postado nesta hora")
        return 0
    env = pi.ler_env()
    chave, conta, fb = env.get("ZERNIO_API_KEY"), env.get("ZERNIO_IG_CONTA"), env.get("ZERNIO_FB_CONTA")
    if not chave or not conta:
        raise SystemExit("faltam ZERNIO_API_KEY e/ou ZERNIO_IG_CONTA no services/agents/.env")
    uf, us = pi.enviar_imagem(cf, chave), pi.enviar_imagem(cs, chave)
    plataformas = [
        {"platform": "instagram", "accountId": conta},
        {"platform": "instagram", "accountId": conta, "customMedia": [{"type": "image", "url": us}],
         "platformSpecificData": {"contentType": "story"}},
    ]
    r = pi.chamar("POST", "/posts", chave, {
        "content": texto,
        "mediaItems": [{"type": "image", "url": uf}],
        "publishNow": True,
        "platforms": plataformas,
    }, {"Idempotency-Key": "cnb-ig-card-" + marca})
    post = r.get("post", r)
    info = {"id": post.get("_id") or post.get("id"), "status": post.get("status"), "url": item["u"], "quando": agora.isoformat()}
    if fb:  # post à parte: no Facebook o link é clicável, então vai a URL da matéria no lugar do "link da bio"
        rf = pi.chamar("POST", "/posts", chave, {
            "content": texto.replace("no link da bio: news.cnbmobile.com", item["u"]),
            "mediaItems": [{"type": "image", "url": uf}],
            "publishNow": True,
            "platforms": [{"platform": "facebook", "accountId": fb}],
        }, {"Idempotency-Key": "cnb-fb-card-" + marca})
        pf = rf.get("post", rf)
        info["facebook"] = {"id": pf.get("_id") or pf.get("id"), "status": pf.get("status")}
    json.dump(info, open(os.path.join(pasta, "postado.json"), "w", encoding="utf-8"))
    postados.add(item["u"])
    json.dump(sorted(postados)[-500:], open(ESTADO, "w", encoding="utf-8"))
    print("postado:", info)
    return 0


if __name__ == "__main__":
    sys.exit(main())
