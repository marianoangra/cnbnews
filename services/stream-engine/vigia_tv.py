"""Vigia da TV CNB News: confere se a live está NO AR no YouTube e reinicia o transmissor se cair.

    python3 vigia_tv.py            # uma checagem (timer cnbnews-tv-vigia, a cada 2 min, como root)
    python3 vigia_tv.py --teste    # roda os casos de decisão e sai

Por que existe (30/11/2026): o YouTube derrubou a conexão RTMP e ENCERROU a live hfzDjDfT2Ww às 10h58 BRT.
O transmissor reconectou sozinho às 11h04 e seguiu mandando vídeo (aceito, "Excelente"), mas sem transmissão
ativa no canal: ninguém via nada e ninguém soube por ~10 h. Voltou quando a live nova foi aberta no Studio e
o transmissor foi REINICIADO (o YouTube só liga a live nova numa conexão nova).

Regras:
  - "No ar" = página /live do canal com "isLiveNow":true (a mesma checagem do botão do site, aovivo.ts).
  - Fora do ar por >= FORA_MIN min com o cnbnews-tv rodando -> reinicia o cnbnews-tv (no máximo 1 vez a cada
    ESPERA_MIN min, enquanto continuar fora). Reiniciar com a live fora do ar não custa nada.
  - Erro de rede ao checar NÃO conta como fora do ar (não reinicia às cegas).
  - Estado em /mnt/hd/tv/vigia.json -> o /admin mostra a faixa vermelha "TV fora do ar". Log em ~/cnbnews/tv-vigia.log.
  - Se a live foi ENCERRADA pelo YouTube, reiniciar não basta: é preciso abrir o YouTube Studio (Transmitir ao
    vivo) para ele criar a live nova; o próximo reinício do vigia liga a conexão nela.
"""
import json, os, re, subprocess, sys, time, urllib.request
from datetime import datetime, timezone

TV = os.environ.get("CNB_TV_DIR", "/mnt/hd/tv")
ESTADO = os.path.join(TV, "vigia.json")
LOG = os.environ.get("CNB_TV_VIGIA_LOG", "/home/rafael/cnbnews/tv-vigia.log")
URL_LIVE = os.environ.get("YOUTUBE_LIVE_URL", "https://www.youtube.com/@rafaelmarianobr/live")
SERVICO = "cnbnews-tv.service"
FORA_MIN = 6
ESPERA_MIN = 10


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def checar_youtube():
    """(ao_vivo, video_id). Levanta exceção em erro de rede/HTTP."""
    req = urllib.request.Request(URL_LIVE, headers={
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        "Accept-Language": "pt-BR,pt;q=0.9",
        "Cookie": "CONSENT=YES+1",
    })
    html = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace")
    ao_vivo = re.search(r'"isLiveNow"\s*:\s*true', html) is not None
    m = re.search(r'<link rel="canonical" href="https://www\.youtube\.com/watch\?v=([\w-]{11})"', html)
    return (ao_vivo and m is not None), (m.group(1) if m else None)


def transmissor_ativo():
    r = subprocess.run(["systemctl", "is-active", SERVICO], capture_output=True, text=True)
    return r.stdout.strip() == "active"


def decidir(st, agora, ao_vivo, video_id, ativo):
    """Função pura: devolve (novo_estado, reiniciar?, mensagem_de_log_ou_None)."""
    st = dict(st)
    msg = None
    reiniciar = False
    st["verificadoEm"] = iso(agora)
    st["transmissorAtivo"] = ativo
    st.pop("erro", None)
    if ao_vivo:
        if st.get("foraDesde"):
            msg = f"VOLTOU ao ar ({video_id}) depois de {round((agora - st['foraDesdeTs']) / 60)} min fora"
        elif st.get("videoId") != video_id:
            msg = f"no ar · {video_id}"
        st.update(aoVivo=True, videoId=video_id, foraDesde=None, foraDesdeTs=None, alerta=None)
        return st, False, msg
    if not st.get("foraDesde"):
        st["foraDesde"], st["foraDesdeTs"] = iso(agora), agora
        msg = "saiu do ar (canal sem transmissão)"
    st["aoVivo"] = False
    fora_min = (agora - st["foraDesdeTs"]) / 60
    if fora_min >= FORA_MIN:
        ult = st.get("ultimoReinicioTs") or 0
        if ativo and agora - ult >= ESPERA_MIN * 60:
            reiniciar = True
            st["ultimoReinicio"], st["ultimoReinicioTs"] = iso(agora), agora
            st["reinicios"] = (st.get("reinicios") or [])[-9:] + [iso(agora)]
            msg = f"fora do ar há {round(fora_min)} min: reiniciando o transmissor"
        st["alerta"] = (
            "Transmissor parado na rig (cnbnews-tv não está rodando)." if not ativo else
            "A live do YouTube está fora do ar. O vigia reinicia o transmissor a cada 10 min; se não voltar, "
            "abra o YouTube Studio > Transmitir ao vivo (o YouTube encerra a live e só cria outra pelo Studio)."
        )
    return st, reiniciar, msg


def log(m):
    linha = f"[{datetime.now(timezone.utc).strftime('%d/%m %H:%M:%S')} UTC] {m}\n"
    try:
        with open(LOG, "a") as f:
            f.write(linha)
    except OSError:
        sys.stderr.write(linha)


def main():
    agora = time.time()
    try:
        with open(ESTADO) as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    try:
        ao_vivo, vid = checar_youtube()
    except Exception as e:  # rede/HTTP: não decide nada, só registra
        st["erro"], st["verificadoEm"] = str(e)[:200], iso(agora)
        gravar(st)
        return
    st, reiniciar, msg = decidir(st, agora, ao_vivo, vid, transmissor_ativo())
    if msg:
        log(msg)
    if reiniciar:
        r = subprocess.run(["systemctl", "restart", SERVICO], capture_output=True, text=True)
        if r.returncode != 0:
            log(f"falha ao reiniciar: {r.stderr.strip()[:200]}")
    gravar(st)


def gravar(st):
    tmp = ESTADO + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f, ensure_ascii=False, indent=1)
    os.chmod(tmp, 0o644)
    os.replace(tmp, ESTADO)


def teste():
    t0 = 1_000_000.0
    st, r, m = decidir({}, t0, True, "AAAAAAAAAAA", True)
    assert st["aoVivo"] and not r and st["alerta"] is None and m.startswith("no ar")
    st, r, m = decidir(st, t0 + 120, False, None, True)
    assert not r and st["foraDesde"] and not st.get("alerta") and "saiu" in m
    st, r, _ = decidir(st, t0 + 120 + 5 * 60, False, None, True)
    assert not r and not st.get("alerta")  # 5 min: ainda espera
    st, r, _ = decidir(st, t0 + 120 + 6 * 60, False, None, True)
    assert r and st["alerta"] and len(st["reinicios"]) == 1  # 6 min: reinicia e alerta
    st, r, _ = decidir(st, t0 + 120 + 10 * 60, False, None, True)
    assert not r  # 4 min depois do reinício: espera
    st, r, _ = decidir(st, t0 + 120 + 16 * 60, False, None, True)
    assert r and len(st["reinicios"]) == 2  # 10 min depois: tenta de novo
    st, r, m = decidir(st, t0 + 120 + 18 * 60, True, "BBBBBBBBBBB", True)
    assert st["aoVivo"] and st["alerta"] is None and st["foraDesde"] is None and "VOLTOU" in m
    st, r, _ = decidir({}, t0, False, None, False)
    st, r, _ = decidir(st, t0 + 7 * 60, False, None, False)
    assert not r and "parado" in st["alerta"]  # transmissor parado: não reinicia (systemd cuida), só alerta
    print("ok: 8 casos")


if __name__ == "__main__":
    teste() if "--teste" in sys.argv else main()
