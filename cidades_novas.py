"""Cidades novas no automático (30/11/2026, pedido do Rafael: 50 por dia, sem fotos).

O robô (robo_cnb.py) chama adicionar_do_dia() no começo do ciclo. Uma vez por dia, a partir das 3h de Brasília,
entram as próximas N cidades por população (Censo 2022, scripts/dados/municipios_br.json), de qualquer estado.
Tudo da cidade fica no content/cidades/<slug>/_index.md (o git add content/ do robô já leva):

    title: "Nome (UF)"      busca: "Nome UF" (Google Notícias)   lat/lon (clima)   populacao   auto: AAAA-MM-DD
    homonimo: true          quando existe outro município com o mesmo nome: slug ganha -uf e a manchete
                            precisa trazer o nome como LUGAR (CIDADES_AMBIGUAS, igual às cidades feitas à mão)

Sem foto (fundo da marca), sem cartão og próprio e sem fonte de prefeitura: isso continua manual.
Nome que é palavra do dicionário ("Contagem", "Campinas", "Cascavel") vira comum: true pelo LanguageTool da rig
(127.0.0.1:8081): a manchete precisa trazer o nome como lugar. Corretor fora do ar = marca como comum (lado seguro).
"""
import json
import os
import re
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

RAIZ = os.path.dirname(os.path.abspath(__file__))
DADOS = os.path.join(RAIZ, "scripts", "dados", "municipios_br.json")
PASTA = os.path.join(RAIZ, "content", "cidades")
ESTADO = os.path.join(RAIZ, ".robo_cidades_novas.json")  # fora do git (.gitignore)
# 03/12/2026: PAUSADO pelo Rafael ("fiquem as cidades que já estão, não vou somar mais por enquanto").
# Para religar: ROBO_CIDADES_POR_DIA=50 no ambiente do cnbnews.service (ou voltar o padrão aqui) e reiniciar o serviço.
POR_DIA = int(os.environ.get("ROBO_CIDADES_POR_DIA", "0"))
HORA_BRT = 3
BRT = timezone(timedelta(hours=-3))


def _norm(s):
    s = unicodedata.normalize("NFD", s).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", " ", s.replace("'", "")).strip()


def _slug(s):
    return _norm(s).replace(" ", "-")


def _raiz_ocupada():
    """Nomes da raiz do site: a pasta da cidade não pode repetir (a página da raiz ganharia)."""
    nomes = set()
    for d in ("content", "static"):
        for x in os.listdir(os.path.join(RAIZ, d)):
            nomes.add(x.rsplit(".", 1)[0])
    return nomes


def existentes():
    """{(nome normalizado, UF)} e {slug} das cidades que já existem."""
    pares, slugs = set(), set()
    for slug in os.listdir(PASTA):
        idx = os.path.join(PASTA, slug, "_index.md")
        if not os.path.isfile(idx):
            continue
        slugs.add(slug)
        m = re.search(r'title: "(.+?) \((\w\w)\)"', open(idx, encoding="utf-8").read())
        if m:
            pares.add((_norm(m.group(1)), m.group(2)))
    return pares, slugs


def proximas(n, municipios=None):
    municipios = municipios if municipios is not None else json.load(open(DADOS, encoding="utf-8"))
    contagem = {}
    for m in municipios:
        contagem[_norm(m["nome"])] = contagem.get(_norm(m["nome"]), 0) + 1
    pares, slugs = existentes()
    ocupado = _raiz_ocupada() | slugs
    out = []
    for m in municipios:  # já vem em ordem de população
        if (_norm(m["nome"]), m["uf"]) in pares:
            continue
        homonimo = contagem[_norm(m["nome"])] > 1
        slug = _slug(m["nome"])
        if homonimo or slug in ocupado:
            slug = f"{slug}-{m['uf'].lower()}"
        if slug in ocupado:
            continue
        ocupado.add(slug)
        out.append(dict(m, slug=slug, homonimo=homonimo))
        if len(out) >= n:
            break
    return out


def palavra_comum(nome):
    """True se o nome em minúsculas passa no corretor (é palavra do dicionário) ou se o corretor não respondeu.
    Só nome de UMA palavra: o LanguageTool aceita "juiz de fora" e "ribeirão preto" e eles não são ambíguos.
    Ainda pega topônimo que o dicionário conhece (Jundiaí, Piracicaba): perde manchete, mas não erra a cidade."""
    if re.search(r"[\s-]", nome.strip()):
        return False
    try:
        dados = urllib.parse.urlencode({"text": nome.lower(), "language": "pt-BR",
                                        "enabledCategories": "TYPOS", "enabledOnly": "true"}).encode()
        r = json.load(urllib.request.urlopen("http://127.0.0.1:8081/v2/check", dados, timeout=20))
        return not r.get("matches")
    except Exception:
        return True


def criar(c, hoje):
    pasta = os.path.join(PASTA, c["slug"])
    os.makedirs(pasta, exist_ok=True)
    busca = f'{unicodedata.normalize("NFD", c["nome"]).encode("ascii", "ignore").decode().replace(chr(39), "")} {c["uf"]}'
    linhas = [
        "---",
        f'title: "{c["nome"]} ({c["uf"]})"',
        f'busca: "{busca}"',
        f'lat: {c["lat"]}',
        f'lon: {c["lon"]}',
        f'populacao: {c["pop"]}',
    ]
    if c["homonimo"]:
        linhas.append("homonimo: true")
    if palavra_comum(c["nome"]):
        linhas.append("comum: true")
    linhas += [f"auto: {hoje}", "---", ""]
    with open(os.path.join(pasta, "_index.md"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(linhas))


def adicionar_do_dia(agora=None):
    """Cria as cidades do dia se ainda não criou hoje e já passou das 3h BRT. Devolve a lista criada."""
    agora = agora or datetime.now(BRT)
    hoje = agora.strftime("%Y-%m-%d")
    try:
        estado = json.load(open(ESTADO, encoding="utf-8"))
    except (OSError, ValueError):
        estado = {}
    if estado.get("ultimo") == hoje or agora.hour < HORA_BRT or POR_DIA <= 0:
        return []
    novas = proximas(POR_DIA)
    for c in novas:
        criar(c, hoje)
    estado["ultimo"] = hoje
    estado.setdefault("historico", {})[hoje] = [c["slug"] for c in novas]
    with open(ESTADO, "w", encoding="utf-8") as f:
        json.dump(estado, f, ensure_ascii=False, indent=1)
    return novas


def carregar_auto():
    """[(slug, "Nome (UF)", busca, homonimo, uf, comum)] das cidades criadas aqui (têm 'busca:' no _index.md)."""
    out = []
    for slug in sorted(os.listdir(PASTA)):
        idx = os.path.join(PASTA, slug, "_index.md")
        if not os.path.isfile(idx):
            continue
        t = open(idx, encoding="utf-8").read()
        b = re.search(r'^busca: "(.+)"$', t, re.M)
        tit = re.search(r'^title: "(.+?) \((\w\w)\)"$', t, re.M)
        if b and tit:
            out.append((slug, f"{tit.group(1)} ({tit.group(2)})", b.group(1), bool(re.search(r"^homonimo: true$", t, re.M)), tit.group(2),
                        bool(re.search(r"^comum: true$", t, re.M))))
    return out


def regex_homonimo(uf, nome, municipios=None):
    """Para a manchete de homônimo: descarta se cita a UF de outro município com o mesmo nome."""
    municipios = municipios if municipios is not None else json.load(open(DADOS, encoding="utf-8"))
    outras = sorted({m["uf"].lower() for m in municipios if _norm(m["nome"]) == _norm(nome) and m["uf"] != uf})
    if not outras:
        return ""
    u = "|".join(outras)
    return rf"\(({u})\)|[-/]({u})\b"  # sem o espaço: " se", " to", " ma" são palavras comuns
