#!/usr/bin/env bash
# Vyrobí testovací nahrávky ze testdata/text.txt (hlas Zuzana z macOS) ve třech podmínkách. Syntetická řeč NENÍ
# náhrada skutečné přednášky: slouží jen k ověření, že celý řetězec (zvuk → přepis → WER) funguje.
set -euo pipefail
cd "$(dirname "$0")/.."
FF=$(uv run python -c "import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())")
say -v Zuzana -r 165 -f testdata/text.txt -o testdata/ciste.aiff
$FF -y -loglevel error -i testdata/ciste.aiff -ac 1 -ar 16000 testdata/ciste.wav
# "sál": dozvuk (několik ozvěn), ztišení (vzdálený mikrofon) a růžový šum (publikum, klimatizace)
$FF -y -loglevel error -i testdata/ciste.wav -f lavfi -i "anoisesrc=color=pink:amplitude=0.04:sample_rate=16000" \
  -filter_complex "[0:a]aecho=0.8:0.8:50|90|140:0.5|0.4|0.3,volume=0.5[r];[r][1:a]amix=inputs=2:duration=first:normalize=0" \
  -ac 1 -ar 16000 testdata/sal.wav
# "Teams": silná ztrátová komprese hovoru
$FF -y -loglevel error -i testdata/ciste.wav -c:a aac -b:a 20k -ac 1 -ar 16000 testdata/teams.m4a
rm -f testdata/ciste.aiff
ls -la testdata
