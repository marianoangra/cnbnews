"""Monta o reel vertical 1080x1920 da CNB News a partir de um áudio (narração) e uma foto de arquivo.

Foto com zoom lento + selo + faixa da manchete (caixa branca, barra vermelha) + legenda sincronizada com a fala
+ crédito da foto e aviso de IA + cartão final "link da bio". Quem chama é scripts/reel_ig.py.

    python scripts/reel_montar.py --audio voz.mp4 --roteiro roteiro.txt --manchete "..." --chip "BRASIL · EDUCAÇÃO" \
        --foto static/fotos/x.jpg --credito "foto de arquivo · Autor (CC BY 4.0)" --saida reel.mp4

Legenda: sem transcrição. O tempo de cada trecho é proporcional ao número de letras, com as fronteiras de frase
e vírgula presas nas pausas reais da fala (ffmpeg silencedetect). Para 25-40 s de fala isso fica em ~0,3 s.
"""
import argparse, os, re, shutil, subprocess, sys, tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cartoes_og import VERMELHO, PRETO, BRANCO, fonte, selo  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

W, H = 1080, 1920
X0, XMAX = 64, 940  # zona segura: os ícones do Reels ficam à direita, usuário/legenda embaixo
AVISO_PADRAO = "Narração com voz gerada por IA"


def duracao(arq):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", arq]).decode().strip())


def pausas(arq):
    log = subprocess.run(["ffmpeg", "-nostats", "-i", arq, "-af", "silencedetect=noise=-35dB:d=0.25", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    ini = [float(x) for x in re.findall(r"silence_start: ([0-9.]+)", log)]
    fim = [float(x) for x in re.findall(r"silence_end: ([0-9.]+)", log)]
    return [(a + b) / 2 for a, b in zip(ini, fim)]


def relogio(texto, total, ps):
    """Devolve t(i): instante (s) em que o caractere i do texto é falado."""
    n = len(texto)
    t0, t1 = 0.15, total - 0.25
    prop = lambda i: t0 + (t1 - t0) * i / n
    ancoras, usadas = [(0, t0)], set()
    for m in re.finditer(r"[.?!,]\s", texto):
        i = m.end()
        perto = [p for p in ps if abs(p - prop(i)) < 1.8 and p not in usadas]
        if perto:
            p = min(perto, key=lambda p: abs(p - prop(i)))
            if p > ancoras[-1][1]:
                ancoras.append((i, p))
                usadas.add(p)
    ancoras.append((n, t1))

    def t(i):
        for (i0, a), (i1, b) in zip(ancoras, ancoras[1:]):
            if i0 <= i <= i1:
                return a + (b - a) * (i - i0) / max(1, i1 - i0)
        return t1
    return t


def trechos(texto, max_pal=5):
    """Pedaços curtos de legenda que não atravessam fim de frase nem deixam 1 palavra sozinha."""
    out, pos = [], 0
    for frase in re.split(r"(?<=[.?!])\s+", texto):
        pal, k = frase.split(), 0
        while k < len(pal):
            fim = min(len(pal), k + max_pal)
            if len(pal) - fim == 1:
                fim += 1
            pedaco = " ".join(pal[k:fim])
            i = texto.index(pedaco, pos)
            out.append((pedaco, i))
            pos, k = i + len(pedaco), fim
    return out


def linhas(d, txt, f, larg):
    out, cur = [], ""
    for p in txt.split():
        t = (cur + " " + p).strip()
        if d.textlength(t, font=f) <= larg:
            cur = t
        else:
            out.append(cur)
            cur = p
    out.append(cur)
    return out


def camada_fixa(caminho, manchete, chip, credito, aviso):
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    grad = Image.new("L", (1, H))
    for y in range(H):  # escurece o topo (selo) e a metade de baixo (legenda)
        baixo = max(0, min(1, (y - H * 0.38) / (H * 0.42))) * 215
        alto = max(0, min(1, (420 - y) / 300)) * 170
        grad.putpixel((0, y), int(max(baixo, alto)))
    img.paste(Image.new("RGBA", (W, H), (0, 0, 0, 255)), (0, 0), grad.resize((W, H)))
    d = ImageDraw.Draw(img)
    selo(d, X0, 150, 1.15)
    fc = fonte(30)
    tb = d.textbbox((0, 0), chip, font=fc)
    d.rounded_rectangle([X0, 250, X0 + tb[2] - tb[0] + 32, 300], radius=6, fill=VERMELHO)
    d.text((X0 + 16 - tb[0], 275 - (tb[3] - tb[1]) / 2 - tb[1]), chip, font=fc, fill=BRANCO)
    fm, y = fonte(54), 1010
    ls = linhas(d, manchete, fm, XMAX - X0 - 60)[:3]
    alt = 30 + len(ls) * 66 + 18
    d.rectangle([X0, y, XMAX, y + alt], fill=(255, 255, 255, 245))
    d.rectangle([X0, y, X0 + 12, y + alt], fill=VERMELHO)
    for k, l in enumerate(ls):
        d.text((X0 + 36, y + 24 + k * 66), l, font=fm, fill=PRETO)
    fp, yc = fonte(24, 600), 1500
    for t in (credito, aviso):
        if t:
            d.text((X0, yc), t, font=fp, fill=(225, 228, 233))
            yc += 34
    img.save(caminho)
    return y + alt + 50


def camada_legenda(caminho, txt, y):
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    f = fonte(66)
    for k, l in enumerate(linhas(d, txt, f, XMAX - X0)[:3]):
        d.text((X0, y + k * 80), l, font=f, fill=BRANCO, stroke_width=7, stroke_fill=(0, 0, 0))
    img.save(caminho)


def camada_final(caminho):
    img = Image.new("RGBA", (W, H), (12, 13, 16, 255))
    d = ImageDraw.Draw(img)
    selo(d, X0, 640, 1.9)
    f = fonte(64)
    d.text((X0, 860), "Mais notícias no", font=f, fill=BRANCO)
    d.text((X0, 940), "link da bio.", font=f, fill=VERMELHO)
    d.text((X0, 1090), "news.cnbmobile.com", font=fonte(44, 700), fill=(201, 204, 211))
    img.save(caminho)


def tem_nvenc():
    try:
        r = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=256x256:d=0.2", "-c:v", "h264_nvenc", "-f", "null", "-"],
                           capture_output=True, timeout=30)
        return r.returncode == 0
    except Exception:
        return False


def montar(audio, roteiro, manchete, chip, foto, saida, credito="", aviso=AVISO_PADRAO):
    texto = " ".join(roteiro.split())
    total = duracao(audio)
    t = relogio(texto, total, pausas(audio))
    tmp = tempfile.mkdtemp(prefix="reel_")
    try:
        y_leg = camada_fixa(os.path.join(tmp, "fixa.png"), manchete, chip, credito, aviso)
        camada_final(os.path.join(tmp, "final.png"))
        n = int(total * 25) + 1
        entradas = ["-loop", "1", "-framerate", "25", "-t", f"{total:.2f}", "-i", foto,
                    "-i", audio, "-loop", "1", "-i", os.path.join(tmp, "fixa.png")]
        filtro = [f"[0:v]scale=w='if(gt(a,1600/2844),-2,1600)':h='if(gt(a,1600/2844),2844,-2)',crop=1600:2844,"
                  f"zoompan=z='1+0.12*on/{n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={W}x{H}:fps=25,format=yuv420p[bg]",
                  "[bg][2:v]overlay=0:0:shortest=1[v0]"]
        ult, idx = "v0", 3
        ps = trechos(texto)
        for k, (txt, i0) in enumerate(ps):
            arq = os.path.join(tmp, f"l{k:02d}.png")
            camada_legenda(arq, txt, y_leg)
            ini = t(i0) - 0.05
            fim = t(ps[k + 1][1]) - 0.05 if k + 1 < len(ps) else total
            entradas += ["-i", arq]
            filtro.append(f"[{ult}][{idx}:v]overlay=0:0:enable='between(t,{ini:.2f},{fim:.2f})'[v{k + 1}]")
            ult, idx = f"v{k + 1}", idx + 1
        entradas += ["-loop", "1", "-i", os.path.join(tmp, "final.png")]
        filtro.append(f"[{ult}][{idx}:v]overlay=0:0:enable='gte(t,{total - 1.6:.2f})',format=yuv420p[vout]")
        cod = ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "6M", "-maxrate", "9M"] if tem_nvenc() \
            else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"]
        subprocess.run(["ffmpeg", "-y", "-v", "error", *entradas, "-filter_complex", ";".join(filtro),
                        "-map", "[vout]", "-map", "1:a", "-t", f"{total:.2f}", "-r", "25", *cod, "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart", saida], check=True)
        return {"duracao": round(total, 1), "trechos": [(round(t(i), 2), x) for x, i in ps]}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--audio", required=True)
    p.add_argument("--roteiro", required=True)
    p.add_argument("--manchete", required=True)
    p.add_argument("--chip", default="BRASIL")
    p.add_argument("--foto", required=True)
    p.add_argument("--credito", default="")
    p.add_argument("--aviso", default=AVISO_PADRAO)
    p.add_argument("--saida", required=True)
    a = p.parse_args()
    r = montar(a.audio, open(a.roteiro, encoding="utf-8").read(), a.manchete, a.chip, a.foto, a.saida, a.credito, a.aviso)
    for s, x in r["trechos"]:
        print(f"{s:6.2f}s  {x}")
    print("ok", a.saida, r["duracao"], "s")


if __name__ == "__main__":
    main()
