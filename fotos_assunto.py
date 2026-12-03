"""Escolhe a foto do banco da cidade pelo ASSUNTO da notícia (03/12/2026, pedido do Rafael: "a IA decide se usa").

Antes a foto era sorteio (layouts/partials/foto.html). Agora o robô pergunta ao modelo qual foto do banco
(data/fotos/<slug>.json, pela LEGENDA) combina com a notícia e grava `foto_banco: "/fotos/..."` no front matter.
O modelo pode responder 0 (nenhuma combina): aí o site segue no sorteio. Foto errada engana mais do que foto
genérica, então a regra do prompt é conservadora e a resposta é conferida aqui:
  - o número tem de existir na lista;
  - a foto escolhida precisa ter ao menos uma palavra em comum com a notícia OU o modelo tem de apontar o tema
    (esporte, saúde, religião, educação, clima, trânsito...) e esse tema aparecer na legenda.
Desligar: ROBO_FOTO_ASSUNTO=0. Qualquer erro devolve None (a nota sai normalmente, com sorteio).
Testar com pautas reais: python3 fotos_assunto.py <slug> "manchete"
"""
import json, os, re, unicodedata

RAIZ = os.path.dirname(os.path.abspath(__file__))
LIGADO = os.environ.get("ROBO_FOTO_ASSUNTO", "1") != "0"
MAX_FOTOS = 24

# tema → palavras que provam, na LEGENDA, que a foto é daquele tema
TEMAS = {
    "esporte": "estadio ginasio campo quadra arena esport futebol piscina pista",
    "saude": "hospital santa casa upa ubs posto saude ame clinica pronto",
    "religiao": "igreja matriz catedral capela santuario basilica paroquia cruzeiro mosteiro templo",
    "educacao": "escola colegio faculdade universidade campus etec fatec senai biblioteca creche",
    "transito": "rodovia avenida rua estrada ponte viaduto rodoviaria terminal trevo pedagio transito ferrovia estacao",
    "clima": "ceu nuvem nuvens por do sol sol chuva tempestade neblina amanhecer entardecer horizonte",
    "governo": "prefeitura camara paco forum municipal",
    "natureza": "rio lago lagoa represa cachoeira serra mata parque praia mar morro montanha",
    "cultura": "teatro museu centro cultural cinema coreto monumento estatua memorial",
    "economia": "comercio centro mercado feira industria fabrica usina porto loja",
    "campo": "fazenda plantacao lavoura cana cafe gado rural sitio",
}
VAZIAS = set("a o as os de da do das dos em no na nos nas e para por com um uma que se ao aos sua seu apos sobre entre ate mais "
             "cidade municipio prefeitura sao santo santa nova novo vista foto imagem".split())


def _norm(t):
    t = unicodedata.normalize("NFD", t or "").encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9 ]+", " ", t)


def _palavras(t):
    return {p for p in _norm(t).split() if len(p) > 3 and p not in VAZIAS}


def banco(slug):
    try:
        with open(os.path.join(RAIZ, "data", "fotos", f"{slug}.json"), encoding="utf-8") as f:
            return [x for x in json.load(f) if x.get("arquivo") and x.get("legenda")][:MAX_FOTOS]
    except Exception:
        return []


def conferir(resposta, fotos, titulo, desc, cidade=""):
    """Valida a resposta do modelo. Devolve o caminho da foto ou None."""
    try:
        n = int(resposta.get("foto", 0))
    except Exception:
        return None
    if n < 1 or n > len(fotos):
        return None
    leg = fotos[n - 1]["legenda"]
    da_cidade = _palavras(cidade)
    comum = (_palavras(leg) & _palavras(f"{titulo} {desc}")) - da_cidade
    if comum:
        return fotos[n - 1]["arquivo"]
    prova = TEMAS.get(_norm(str(resposta.get("tema", ""))).strip())
    if prova and any(re.search(rf"\b{re.escape(p)}", _norm(leg)) for p in prova.split()):
        return fotos[n - 1]["arquivo"]
    return None


def prompt(cidade, titulo, desc, fotos):
    lista = "\n".join(f"{i}. {f['legenda']}" for i, f in enumerate(fotos, 1))
    return (
        "Você é editor de fotografia de um jornal. Escolha, no banco de fotos da cidade, a foto de arquivo que ilustra a notícia.\n"
        f"CIDADE: {cidade}\nNOTÍCIA: {titulo}\nRESUMO: {desc}\n\nFOTOS DISPONÍVEIS (pela legenda):\n{lista}\n\n"
        "Regras:\n"
        "- Escolha uma foto SÓ se ela mostrar o lugar citado na notícia (o mesmo prédio, praça, rua, rio, estádio) "
        "ou um lugar do mesmo tema (notícia de saúde com foto de hospital; de esporte com estádio; de missa com igreja; de chuva com céu).\n"
        "- Se nenhuma foto tiver relação clara, responda 0. Não force.\n"
        "- Notícia de crime, acidente ou morte: responda 0.\n"
        f'Temas possíveis: {", ".join(TEMAS)}.\n'
        'Responda só em JSON: {"foto": número ou 0, "tema": "um dos temas ou vazio", "motivo": "até 12 palavras"}'
    )


def escolher(slug, cidade, titulo, desc, gerar_json):
    """gerar_json(prompt) -> dict (o _gerar_json do robo_cnb.py). Devolve '/fotos/...' ou None."""
    if not LIGADO:
        return None
    try:
        fotos = banco(slug)
        if len(fotos) < 2:
            return None
        return conferir(gerar_json(prompt(cidade, titulo, desc, fotos)), fotos, titulo, desc, cidade)
    except Exception as e:
        print(f"[FOTO] {slug}: sem escolha ({e})", flush=True)
        return None


if __name__ == "__main__":
    import sys
    import robo_cnb
    slug, titulo = sys.argv[1], sys.argv[2]
    fotos = banco(slug)
    r = robo_cnb._gerar_json(prompt(slug, titulo, "", fotos))
    print(r, "->", conferir(r, fotos, titulo, "", slug))
