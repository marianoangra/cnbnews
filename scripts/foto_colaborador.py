"""Prepara a foto enviada por um fotógrafo colaborador (chamado pela API da redação, services/agents/src/admin/fotografos.ts).

    python3 scripts/foto_colaborador.py <entrada> <saida.jpg> <miniatura-480.jpg>

Confere que é imagem de verdade, corrige a rotação, APAGA os metadados (EXIF traz GPS e dados da câmera),
reduz para 1600 px de largura e no máximo 280 KB (limite do WhatsApp para a imagem do link) e gera a miniatura de 480 px.
Sai com código 2 e um motivo legível se a foto não serve.
"""
import io, sys
from PIL import Image, ImageOps

LIMITE, LARGURA, MINI, MIN_LADO = 280 * 1024, 1600, 480, 900
Image.MAX_IMAGE_PIXELS = 60_000_000


def falha(msg):
    print(msg)
    sys.exit(2)


def main(entrada, saida, mini):
    try:
        with Image.open(entrada) as t:
            t.verify()
        im = Image.open(entrada)
        if im.format not in ('JPEG', 'PNG', 'WEBP'):
            falha('formato não aceito: envie JPG, PNG ou WebP')
        im = ImageOps.exif_transpose(im).convert('RGB')
    except SystemExit:
        raise
    except Exception:
        falha('o arquivo não é uma imagem válida')
    if max(im.size) < MIN_LADO:
        falha(f'foto pequena demais: o lado maior precisa ter pelo menos {MIN_LADO} px')
    if im.height > im.width * 1.1:
        falha('envie a foto deitada (paisagem): o site corta foto em pé')
    if im.width > LARGURA:
        im = im.resize((LARGURA, round(im.height * LARGURA / im.width)), Image.LANCZOS)
    for q in (86, 80, 74, 68, 62, 56, 50):
        b = io.BytesIO()
        im.save(b, 'JPEG', quality=q, optimize=True, progressive=True)
        if b.tell() <= LIMITE:
            break
    open(saida, 'wb').write(b.getvalue())
    m = im.resize((MINI, round(im.height * MINI / im.width)), Image.LANCZOS)
    m.save(mini, 'JPEG', quality=78, optimize=True, progressive=True)
    print(f'ok {im.width}x{im.height} {b.tell()}')


if __name__ == '__main__':
    if len(sys.argv) != 4:
        falha('uso: foto_colaborador.py entrada saida mini')
    main(*sys.argv[1:])
