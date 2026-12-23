"""Render one animated short: python animated/make.py <story> <outdir>
Edge voice with word timings -> frames drawn by stories.js in headless Chromium -> music, whooshes, captions -> mp4.
Uploads nothing. No photos and no AI images are used."""
import asyncio, base64, json, os, subprocess, sys, urllib.parse, urllib.request, wave
import edge_tts, numpy as np
from concurrent.futures import ThreadPoolExecutor
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__)); FPS, SR, GAP, TAIL = 30, 44100, 0.16, 0.7
key, out = sys.argv[1], sys.argv[2]; os.makedirs(out, exist_ok=True); tmp = os.path.join(out, 'tmp'); os.makedirs(tmp, exist_ok=True)

pool = ThreadPoolExecutor(1)  # Playwright's sync API holds this thread's event loop, so the voice runs in another
def ff(*a): return subprocess.run(['ffmpeg', '-v', 'error', '-y', *a], check=True)
def pcm(path):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32).copy()

async def say(text, voice, rate, mp3):
    for attempt in range(4):
        try:
            marks = []
            with open(mp3, 'wb') as f:
                async for c in edge_tts.Communicate(text, voice, rate=rate, boundary='WordBoundary').stream():
                    if c['type'] == 'audio': f.write(c['data'])
                    elif c['type'] == 'WordBoundary': marks.append((c['text'], c['offset'] / 1e7, c['duration'] / 1e7))
            if marks: return marks
        except Exception as e: print('voice retry:', e)
        await asyncio.sleep(5 * (attempt + 1))
    raise SystemExit('no voice: Edge refused four times')

def align(line, marks):
    """Start time of every written word, from the spoken marks."""
    starts, pos, spans = {}, 0, []
    for w in line.split(' '): spans.append((pos, pos + len(w), w)); pos += len(w) + 1
    cur, low = 0, line.lower()
    for text, s, _ in marks:
        i = low.find(text.lower(), cur)
        if i < 0: continue
        cur = i + len(text)
        for n, (a, b, _) in enumerate(spans):
            if a <= i < b: starts.setdefault(n, s)
    last = 0.0; res = []
    for n, (_, _, w) in enumerate(spans): last = starts.get(n, last); res.append((w, last))
    return res

def groups(words):
    """Caption groups of up to three words that never run past a comma or full stop."""
    g, n, out_ = 0, 0, []
    for w, s in words:
        if n == 3: g, n = g + 1, 0
        out_.append((w, s, g)); n += 1
        if w[-1] in '.,!?:': g, n = g + 1, 0
    return out_

with sync_playwright() as pw:
    b = pw.chromium.launch(); page = b.new_page()
    errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto('file://' + os.path.join(HERE, 'page.html'))
    st = page.evaluate("k=>{const {scenes,...r}=STORIES[k];return {...r,n:scenes.length}}", key)
    assert st['n'] == len(st['lines']), 'one scene per line'
    page.evaluate('document.fonts.ready')
    voice, cuts, words, t = [], [], [], 0.0
    for i, line in enumerate(st['lines']):
        mp3 = f'{tmp}/{i}.mp3'; marks = pool.submit(asyncio.run, say(line, st['voice'], st['rate'], mp3)).result(); a = pcm(mp3)
        a = a[:int((marks[-1][1] + marks[-1][2] + .12) * SR)]
        cuts.append(round(t, 3)); words += [{'w': w, 's': round(t + s, 3), 'g': f'{i}-{g}'} for w, s, g in groups(align(line, marks))]
        a = np.concatenate([a, np.zeros(int(GAP * SR), np.float32)]); voice.append(a); t += len(a) / SR
    end = t + st.get('tail', TAIL); N = int(end * SR); v = np.concatenate(voice); v = np.pad(v, (0, max(0, N - len(v))))[:N]
    if np.sqrt((v ** 2).mean()) < .01: raise SystemExit('the voice track is silent')
    fx = np.zeros(N, np.float32); rng = np.random.default_rng(1); n = int(.38 * SR); x = np.linspace(0, 1, n)
    noise = np.convolve(rng.normal(0, 1, n), np.ones(14) / 14, 'same')
    for c in cuts[1:]:
        s = int(max(0, c - .2) * SR); w = (noise * np.sin(np.pi * x) ** 2 * .34)[:N - s]; fx[s:s + len(w)] += w.astype(np.float32)
    if st.get('fart'):  # drawn from noise and a buzzing tone: one on the word itself, one in the silence after the last line
        for at, L, amp in [(next(w['s'] for w in words if 'fart' in w['w'].lower()) + .3, .4, .16), (t + .1, .95, .5)]:
            n = int(L * SR); x = np.linspace(0, 1, n); f = 92 - 30 * x + 9 * np.sin(x * 23) + np.cumsum(rng.normal(0, .06, n))
            ph = np.cumsum(f) / SR; tone = np.exp(-((ph % 1) * 7)) * 2 - .5; hiss = np.convolve(rng.normal(0, 1, n), np.ones(9) / 9, 'same')
            env = np.minimum(1, x * 25) * (1 - x) ** .5 * (.7 + .3 * np.sin(x * L * 2 * np.pi * 11)); w = np.convolve((tone + hiss * .5) * env, np.ones(12) / 12, 'same')
            s = int(at * SR); w = (w / np.abs(w).max() * amp)[:N - s]; fx[s:s + len(w)] += w.astype(np.float32)
    url = 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/' + urllib.parse.quote(st['music']) + '.mp3'
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'}); open(f'{tmp}/m.mp3', 'wb').write(urllib.request.urlopen(req, timeout=60).read())
    m = pcm(f'{tmp}/m.mp3'); m = np.tile(m, int(np.ceil(N / len(m))))[:N]; m = m / (np.sqrt((m ** 2).mean()) + 1e-6) * .028
    m[-int(.5 * SR):] *= np.linspace(1, 0, int(.5 * SR))
    v = v / np.sqrt((v[np.abs(v) > .01] ** 2).mean()) * .16; mix = np.clip(v + fx + m, -.98, .98)
    with wave.open(f'{tmp}/a.wav', 'wb') as f: f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR); f.writeframes((mix * 32767).astype('<i2').tobytes())
    mp4 = f'{out}/{key}.mp4'
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', str(FPS), '-i', '-', '-i', f'{tmp}/a.wav', '-af', 'loudnorm=I=-14:TP=-1.5:LRA=9',
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest', '-movflags', '+faststart', mp4], stdin=subprocess.PIPE)
    page.evaluate('a=>{window.A=a}', [key, cuts, round(end, 3), words])
    for i in range(int(end * FPS)):
        d = page.evaluate("t=>{shot(A[0],t,A[1],A[2],A[3]);return c.toDataURL('image/jpeg',.93)}", i / FPS)
        enc.stdin.write(base64.b64decode(d.split(',')[1]))
    enc.stdin.close(); assert enc.wait() == 0 and not errors, errors
    b.close()
marks_ = [(c + (cuts[i + 1] if i + 1 < len(cuts) else end)) / 2 for i, c in enumerate(cuts)]
sel = '+'.join(f'eq(n,{int(m_ * FPS)})' for m_ in marks_)
ff('-i', mp4, '-vf', f"select='{sel}',scale=270:-1,tile={len(cuts)}x1", '-frames:v', '1', f'{out}/{key}.jpg')
json.dump({'story': key, 'channel': st['channel'], 'title': st['title'], 'seconds': round(end, 2), 'cuts': cuts, 'words': words, 'source': st.get('source'),
    'credit': f'Music: "{st["music"]}" by Kevin MacLeod (incompetech.com)\nLicensed under Creative Commons: By Attribution 4.0 — https://creativecommons.org/licenses/by/4.0/'},
    open(f'{out}/{key}.json', 'w', encoding='utf-8'), indent=1, ensure_ascii=False)
subprocess.run(['rm', '-rf', tmp]); print(key, round(end, 1), 's')
# What the voice really says, heard back by a local speech model, so a dropped or misread line shows up.
try:
    from difflib import SequenceMatcher
    from faster_whisper import WhisperModel
    import re
    segs, _ = WhisperModel('small.en', device='cpu', compute_type='int8').transcribe(np.frombuffer(subprocess.run(['ffmpeg', '-v', 'error', '-i', mp4, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], check=True, capture_output=True).stdout, np.float32))
    heard = ' '.join(x.text.strip() for x in segs); n_ = lambda x: re.sub(r"[^a-z0-9 ]", '', x.lower()).split()
    score = SequenceMatcher(None, n_(' '.join(st['lines'])), n_(heard)).ratio()
    open(f'{out}/heard.txt', 'w', encoding='utf-8').write(f'{score:.2f}\n{heard}\n'); print('heard', round(score, 2), heard)
except Exception as e: print('voice check skipped:', e)
