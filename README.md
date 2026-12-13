# Lectern

Record a lecture on your phone, get a transcript back minutes later, and turn it into notes.
Transcription runs **locally on your Mac** (Whisper on Apple Silicon via MLX), so audio never goes to a transcription API.

```
iPhone (PWA) --HTTPS over Tailscale--> small always-on server (queue) <-- your Mac (worker, Whisper)
```

The phone can't talk to a sleeping Mac, so a tiny always-on server holds the queue. The Mac keeps one long-lived
connection open and starts a job the moment a recording arrives (about 0.1-0.2 s after the upload finishes).
When the Mac is asleep, jobs wait and start when it wakes. The audio is deleted from the server once the transcript is back.

## Features
- Installable PWA: record in the app (saved to the phone as you go, pause/resume) or add a file; chunked, resumable upload.
- Real-time transcript while you record: your Mac transcribes about once a second, text flows in word by word and
  settles as sentences are confirmed (about 1-2 s behind the speaker).
- Corrections before anything is shown: your own rules in `~/.lectern/corrections.txt` (`wrong => right`) and snapping of
  unsure words to the subject glossary.
- Transcript with timestamps, one-tap copy with a ready-made prompt for your notes assistant, and a Notes tab to keep the result.
- Per-subject glossaries (built from slide PDFs) passed to Whisper as a prompt for better terminology.
- `lectern compare`: measures the word error rate of model and audio-filter settings on *your* recordings, so you tune with data.
- Phone check screen: server, Mac, home-screen install, microphone, screen wake lock, storage.
- Search across lectures, transcripts, notes and subjects (diacritics-insensitive, jumps to the match with the words highlighted).
- Subjects: attach slide PDFs, your Mac extracts glossary terms from them (editable on the phone) and uses them for better transcripts.
- Mark moments while recording ("this will be on the exam"); they show as flags in the transcript.
- Live transcript as message bubbles, words appearing one by one.
- Touch-reactive particle background that stays out of the way of text and controls.

## Your own vocabulary
Put names, brands and jargon you use (one per line) in `~/.lectern/terms.txt`. They are given to Whisper for every
recording (so it spells them right) and to the polish model. Models: `"model"` is used for everything; set `"live_model"`
(e.g. `"turbo"`) to use a faster model for the live preview only. `large-v3` is clearly more accurate for Czech but about
3x slower per live pass.

## Grammar and spelling polish (optional)
Set `"polish_model": "mlx-community/gemma-3-4b-it-qat-4bit"` in `~/.lectern/config.json` (a 3 GB download on first use,
runs fully on your Mac). A small local language model then proofreads confirmed live sentences (the phone swaps in the
fixed version a moment later) and, after the recording, the whole transcript (swapped in when ready). It only fixes
spelling, diacritics, endings, punctuation and capitalisation, and every answer is sanity-checked: if the model
rewrites too much, the original text is kept. A 4B model is a modest proofreader: it catches many slips, not all.

## Security model
See [SECURITY.md](SECURITY.md). In short: private network only (Tailscale), owner-only access, CSRF-protected API,
strict CSP, validated inputs, hardened ffmpeg calls.

## Setup
Requirements: a Mac with Apple Silicon, `uv`, Tailscale on the Mac and phone, and a small Linux box (any always-on machine).

1. **Server** (Python 3 standard library only): `server/lectern_app.py` is a module with a single `handle(request, method)`
   entry point. Mount it in any `http.server`-based app **listening on loopback only** under `/lectern`, put `web/` next to it
   (as `web/` or `lectern/`), write your Tailscale login into `.lectern-owner` next to the module, and expose the app with
   `tailscale serve`. `python3 server/dev.py` runs it standalone for local testing (`LECTERN_NOAUTH=1`, local use only).
2. **Mac worker**:
   ```bash
   uv sync
   mkdir -p ~/.lectern && cat > ~/.lectern/config.json <<'JSON'
   {"server": "https://<your-host>.ts.net/lectern/api", "model": "turbo", "profile": "basic", "language": "en"}
   JSON
   uv run lectern worker          # long-polls the server and transcribes; run it permanently with launchd KeepAlive
   ```
   `language` is a Whisper language code such as `en` or `cs`; leave it out to auto-detect.
3. **Phone**: open `https://<your-host>.ts.net/lectern/` in Safari, Share, Add to Home Screen.

Models download on first use (`turbo` about 1.6 GB, `large-v3` about 3 GB). On an M4, `turbo` transcribes about 10x faster than real time.

## Command line
```bash
uv run lectern transcribe lecture.mp4 --subject STAT101 --glossary STAT101   # transcribe a file to Markdown
uv run lectern glossary STAT101 slides.pdf                                   # build a glossary from slides
uv run lectern compare lecture.mp4 corrected.txt --start 600 --duration 240  # WER of settings against a corrected excerpt
uv run lectern info
```

## Known limits
- iOS may stop the microphone when the screen locks. The app keeps the screen on and saves what was recorded, but for a
  whole lecture the Voice Memos app plus "Add a file" is the safer path.
- Whisper makes mistakes in technical terms and numbers; the output says so and the notes prompt asks to mark unclear passages.

## License
MIT, see [LICENSE](LICENSE).
