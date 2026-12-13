#!/usr/bin/env bash
# Makes test recordings from testdata/text.txt with a macOS voice (set VOICE, default Samantha) in three conditions.
# Synthetic speech is NOT a substitute for a real lecture: it only checks that the whole chain
# (audio, transcript, WER) works. Put the spoken text in testdata/text.txt and its reference in testdata/reference.txt.
set -euo pipefail
cd "$(dirname "$0")/.."
VOICE="${VOICE:-Samantha}"
FF=$(uv run python -c "import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())")
say -v "$VOICE" -r 165 -f testdata/text.txt -o testdata/clean.aiff
$FF -y -loglevel error -i testdata/clean.aiff -ac 1 -ar 16000 testdata/clean.wav
# "hall": reverb (a few echoes), lower level (distant microphone) and pink noise (audience, air conditioning)
$FF -y -loglevel error -i testdata/clean.wav -f lavfi -i "anoisesrc=color=pink:amplitude=0.04:sample_rate=16000" \
  -filter_complex "[0:a]aecho=0.8:0.8:50|90|140:0.5|0.4|0.3,volume=0.5[r];[r][1:a]amix=inputs=2:duration=first:normalize=0" \
  -ac 1 -ar 16000 testdata/hall.wav
# "call": heavy lossy compression like a video call
$FF -y -loglevel error -i testdata/clean.wav -c:a aac -b:a 20k -ac 1 -ar 16000 testdata/call.m4a
rm -f testdata/clean.aiff
ls -la testdata
