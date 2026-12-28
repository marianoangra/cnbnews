#!/bin/bash
# "ignoreCommand" da Vercel: sai 1 = publica, sai 0 = pula.
# Cada publicação é cobrada por minuto. Os robôs dão push ~25x por dia, então os commits
# deles só publicam 4x por dia: no 1º push depois das 5h, 12h, 17h e 21h (Brasília).
# As matérias puladas não se perdem: vão todas juntas na publicação seguinte.
# Commit manual (qualquer outra mensagem) publica na hora.
MSG=$(git log -1 --format=%s)
case "$MSG" in
  "chore(news): "*|"noticias: "*) ;;
  *) echo "commit manual: publica"; exit 1 ;;
esac

ANT="$VERCEL_GIT_PREVIOUS_SHA"
[ -z "$ANT" ] && { echo "sem publicação anterior conhecida: publica"; exit 1; }
# a Vercel clona só 10 commits; de madrugada pode precisar de mais
git cat-file -e "$ANT^{commit}" 2>/dev/null || git fetch -q --depth=80 https://github.com/marianoangra/cnbnews.git main 2>/dev/null
ULT=$(git log -1 --format=%ct "$ANT" 2>/dev/null)
[ -z "$ULT" ] && { echo "publicação anterior fora do histórico: publica"; exit 1; }

AGORA=${AGORA_TESTE:-$(date +%s)}
LOCAL=$((AGORA - 10800))            # Brasília = UTC-3, sem horário de verão
DIA=$((LOCAL / 86400)); HORA=$((LOCAL % 86400 / 3600))
if   [ $HORA -ge 21 ]; then H=21
elif [ $HORA -ge 17 ]; then H=17
elif [ $HORA -ge 12 ]; then H=12
elif [ $HORA -ge 5 ];  then H=5
else H=21; DIA=$((DIA - 1)); fi
CORTE=$((DIA * 86400 + H * 3600 + 10800))

if [ "$ULT" -lt "$CORTE" ]; then echo "1º push depois das ${H}h: publica"; exit 1; fi
echo "já publicado depois das ${H}h: espera o próximo horário"; exit 0
