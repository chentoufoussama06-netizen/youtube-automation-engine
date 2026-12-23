"""Suárez re-enactment: recreated/suarez.html + Edge voice, crowd and kicks -> mp4. Uploads nothing.
The film slows down a little wherever a spoken line needs longer than its caption."""
import asyncio, base64, os, re, subprocess, sys, urllib.parse, urllib.request, wave
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
import edge_tts, numpy as np
from playwright.sync_api import sync_playwright
VOICE, RATE, MUSIC = sys.argv[1], '+8%', 'Impact Prelude'
FPS, SR, OUT = 30, 44100, 'out'; os.makedirs('tmp', exist_ok=True); os.makedirs(OUT, exist_ok=True)
# start and end on the film's own clock, and what is said there
CUES = [(.15, 2.2, 'This is not the goalkeeper.'), (2.3, 4.2, 'This is Luis Suárez.'), (4.25, 6.1, 'World Cup 2010. Quarter-final.'), (6.15, 8.15, 'The last seconds of extra time.'),
 (8.25, 10.15, 'One goal, and Ghana are through.'), (10.2, 12.55, 'No African team had ever reached a semi-final.'), (12.65, 13.55, 'Appiah shoots.'), (13.6, 14.6, 'Suárez blocks it on the line.'),
 (14.7, 17.1, "Adiyiah heads it. It's going in."), (17.25, 18.6, 'So he uses'), (18.7, 20.9, 'both hands.'), (21.5, 22.7, 'Red card.'), (22.8, 25.1, 'But Ghana still have to score.'),
 (25.3, 27.3, 'Penalty. Asamoah Gyan.'), (27.5, 29.1, 'One kick from history.'), (29.75, 30.75, 'The crossbar!'), (30.9, 32.3, 'He hit the bar.'), (32.4, 34.0, 'And Suárez was watching.'),
 (34.15, 35.7, 'Sent off.'), (35.8, 37.6, 'And celebrating.'), (37.75, 38.9, 'Penalties.'), (38.95, 40.5, 'Ghana miss two.'), (40.6, 42.7, 'Abreu chips it.'), (42.8, 43.65, 'Uruguay win.'),
 (43.9, 45.6, 'He broke the rules, and his team won.'), (45.8, 47.9, 'Hero, or cheat?')]
HITS = [(.72, 'thud'), (13.15, 'kick'), (13.55, 'thud'), (14.7, 'thud'), (18.7, 'thud'), (19.3, 'whistle'), (21.4, 'whistle'), (26.3, 'whistle'), (29.15, 'kick'), (29.75, 'bar'), (41.55, 'kick'), (42.8, 'thud')]
def pcm(p): return np.frombuffer(subprocess.run(['ffmpeg', '-v', 'error', '-i', p, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'], check=True, capture_output=True).stdout, np.float32).copy()
async def say(i, text):
    for n in range(4):
        try: await edge_tts.Communicate(text, VOICE, rate=RATE).save(f'tmp/{i}.mp3'); return
        except Exception as e: print('voice retry', e); await asyncio.sleep(4 * (n + 1))
    raise SystemExit('no voice')
async def everything():
    for i, c in enumerate(CUES): await say(i, c[2])
asyncio.run(everything())
clips = []
for i in range(len(CUES)):
    a = pcm(f'tmp/{i}.mp3'); on = np.flatnonzero(np.abs(a) > .012); clips.append(a[max(0, on[0] - 600):on[-1] + 1800])
F, O = [0.], [0.]  # film clock -> video clock
for (s, e, _), c in zip(CUES, clips):
    O.append(O[-1] + s - F[-1]); F.append(s); O.append(O[-1] + max(e - s, len(c) / SR + .1)); F.append(e)
O.append(O[-1] + 48 - F[-1]); F.append(48.); END = O[-1]; N = int(END * SR); vid = lambda t: float(np.interp(t, F, O))
v = np.zeros(N, np.float32); fx = np.zeros(N, np.float32); rng = np.random.default_rng(2)
for (s, _, _), c in zip(CUES, clips): i = int(vid(s) * SR); v[i:i + len(c)] += c[:N - i]
n = rng.normal(0, 1, N); crowd = np.convolve(n, np.ones(40) / 40, 'same') - np.convolve(n, np.ones(400) / 400, 'same'); crowd /= crowd.std()
loud = np.interp(np.arange(N) / SR, [vid(x) for x in (0, 12.6, 17, 18.7, 21, 25, 29, 29.8, 31, 34, 41, 42.8, 44, 48)], [.02, .02, .04, .055, .025, .014, .03, .06, .02, .03, .02, .06, .025, .02]); fx += (crowd * loud).astype(np.float32)
for t, k in HITS:
    f0, f1, d, a = {'thud': (150, 45, .3, .5), 'kick': (220, 60, .18, .5), 'bar': (880, 840, 1.1, .3), 'whistle': (2900, 2750, .5, .09)}[k]; x = np.linspace(0, 1, int(d * SR))
    w = np.sin(2 * np.pi * np.cumsum(f0 * (f1 / f0) ** x) / SR) * a * np.exp(-5 * x); w *= (1 + .5 * np.sin(x * d * 2 * np.pi * 30)) if k == 'whistle' else 1; i = int(vid(t) * SR); w = w[:N - i]; fx[i:i + len(w)] += w.astype(np.float32)
u = 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/' + urllib.parse.quote(MUSIC) + '.mp3'
open('tmp/m.mp3', 'wb').write(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'}), timeout=60).read())
m = pcm('tmp/m.mp3'); m = np.tile(m, int(np.ceil(N / len(m))))[:N]; m = m / (np.sqrt((m ** 2).mean()) + 1e-6) * .026; m[-SR // 2:] *= np.linspace(1, 0, SR // 2)
v = v / np.sqrt((v[np.abs(v) > .01] ** 2).mean()) * .17; mix = np.clip(v + fx + m, -.98, .98)
with wave.open('tmp/a.wav', 'wb') as f: f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR); f.writeframes((mix * 32767).astype('<i2').tobytes())
MP4 = f'{OUT}/suarez.mp4'
with sync_playwright() as pw:
    b = pw.chromium.launch(); p = b.new_page(); errs = []; p.on('pageerror', lambda e: errs.append(str(e)))
    p.goto('file://' + os.path.abspath('recreated/suarez.html')); p.evaluate("document.fonts.load('40px Anton')"); assert p.evaluate("document.fonts.check('40px Anton')"); p.evaluate('film.go(0)')
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', str(FPS), '-i', '-', '-i', 'tmp/a.wav', '-af', 'loudnorm=I=-14:TP=-1.5:LRA=9', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest', '-movflags', '+faststart', MP4], stdin=subprocess.PIPE)
    for i in range(int(END * FPS)):
        d = p.evaluate("t=>{film.draw(t);return document.getElementById('c').toDataURL('image/jpeg',.93)}", float(np.interp(i / FPS, O, F))); enc.stdin.write(base64.b64decode(d.split(',')[1]))
    enc.stdin.close(); assert enc.wait() == 0 and not errs, errs; b.close()
print('seconds', round(END, 1)); assert END < 59.5, 'too long'
from faster_whisper import WhisperModel
raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', MP4, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], check=True, capture_output=True).stdout
heard = ' '.join(s.text.strip() for s in WhisperModel('small.en', device='cpu', compute_type='int8').transcribe(np.frombuffer(raw, np.float32))[0]); w = lambda x: re.sub(r'[^a-z0-9 ]', '', x.lower()).split()
score = SequenceMatcher(None, w(' '.join(c[2] for c in CUES)), w(heard)).ratio(); print('HEARD', round(score, 2), heard); assert score > .7, 'the voice is not clear'
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', MP4, '-vf', f'fps=18/{END},scale=200:-1,tile=9x2', '-frames:v', '1', '-q:v', '5', f'{OUT}/sheet.jpg'], check=True)
