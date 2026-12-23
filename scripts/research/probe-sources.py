"""Which free sources really work from GitHub? Searches each one, downloads a few
files, and for players counts photos where the face is theirs and nobody else's.
Posts nothing. Writes probe/report.json, probe/report.md and sample files."""
import json, os, re, subprocess, sys, time, traceback
from concurrent.futures import ThreadPoolExecutor
import requests

UA = {'User-Agent': 'yt-automation-research/1.0 (personal project)'}
OUT = 'probe'
os.makedirs(OUT, exist_ok=True)
S = requests.Session(); S.headers.update(UA)

def get(url, tries=4, **kw):
    for n in range(tries):
        r = S.get(url, timeout=40, **kw)
        if r.status_code not in (429, 502, 503): break
        time.sleep(6 * (n + 1))
    r.raise_for_status()
    return r

def save(url, name, cap=40e6, headers=None):
    r = get(url, stream=True, headers=headers or {})
    p = os.path.join(OUT, name); n = 0
    with open(p, 'wb') as f:
        for c in r.iter_content(1 << 16):
            f.write(c); n += len(c)
            if n > cap: break
    return p

def probe(p):
    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', p], capture_output=True, text=True)
    j = json.loads(r.stdout or '{}'); s = (j.get('streams') or [{}])[0]
    return {'w': s.get('width'), 'h': s.get('height'), 'sec': j.get('format', {}).get('duration'), 'kb': os.path.getsize(p) // 1024}

PLAYERS = ['Zlatan Ibrahimović', 'Kylian Mbappé', 'Cristiano Ronaldo', 'Lionel Messi', 'Zinedine Zidane', 'Diego Maradona']
EVENTS = ['Hindenburg disaster', 'Titanic', 'Chernobyl disaster', 'Halifax Explosion']
slug = lambda s: re.sub(r'\W+', '-', s.lower())

def commons(q, kind, n=50):
    j = get('https://commons.wikimedia.org/w/api.php', params={'action': 'query', 'format': 'json', 'generator': 'search', 'gsrnamespace': 6, 'gsrlimit': n,
        'gsrsearch': f'{q} filetype:{kind}', 'prop': 'imageinfo', 'iiprop': 'url|size|extmetadata', 'iiurlwidth': 1280, 'iiextmetadatafilter': 'LicenseShortName|Artist'}).json()
    out = []
    for p in (j.get('query', {}).get('pages') or {}).values():
        i = (p.get('imageinfo') or [{}])[0]
        out.append({'title': p['title'], 'url': i.get('thumburl') or i.get('url'), 'full': i.get('url'), 'w': i.get('width'), 'h': i.get('height'), 'sec': i.get('duration'), 'lic': i.get('extmetadata', {}).get('LicenseShortName', {}).get('value')})
    return out

def openverse(q, pages=2):
    out = []
    for pg in range(1, pages + 1):
        j = get('https://api.openverse.org/v1/images/', params={'q': q, 'license_type': 'commercial,modification', 'page_size': 20, 'page': pg}).json()
        out += [{'title': r.get('title') or '', 'url': r['url'], 'w': r.get('width'), 'h': r.get('height'), 'lic': r.get('license'), 'src': r.get('source')} for r in j.get('results', [])]
        time.sleep(4)
    return out

def refs(name):
    j = get('https://en.wikipedia.org/w/api.php', params={'action': 'query', 'format': 'json', 'titles': name, 'prop': 'pageimages', 'piprop': 'thumbnail', 'pithumbsize': 800, 'redirects': 1}).json()
    return list(j['query']['pages'].values())[0]['thumbnail']['source']

def faces(name, items, tag):
    """How many of these are really them, and alone?"""
    ref = save(refs(name), f'ref-{slug(name)}.jpg')
    paths = {}
    def one(i):
        try: return save(i[1]['url'], f'{tag}-{slug(name)}-{i[0]}.jpg', 15e6), i[1]
        except Exception: return None
    with ThreadPoolExecutor(3) as ex:
        for r in ex.map(one, enumerate(items)):
            if r: paths[r[0]] = r[1]
    plan = os.path.join(OUT, f'plan-{tag}-{slug(name)}.json')
    json.dump({'refs': [ref], 'photos': list(paths)}, open(plan, 'w'))
    r = subprocess.run([sys.executable, 'scripts/production/compose_short.py', 'verify', plan], capture_output=True, text=True)
    try: v = json.loads(r.stdout.strip().splitlines()[-1])
    except Exception: return {'error': (r.stderr or r.stdout)[-300:]}
    mine = [p for p, x in v['photos'].items() if x['same']]
    alone = [p for p in mine if v['photos'][p]['faces'] == 1]
    for p in paths:
        if p not in alone[:4]: os.remove(p)
    return {'downloaded': len(paths), 'is_him': len(mine), 'alone': len(alone), 'samples': [paths[p]['title'][:80] for p in alone[:4]]}

def t_commons_players():
    return {n: {'found': len(l := [i for i in commons(n, 'bitmap') if (i['w'] or 0) >= 900]), **faces(n, l, 'commons')} for n in PLAYERS}
def t_openverse_players():
    return {n: {'found': len(l := openverse(n)), **faces(n, l, 'openverse')} for n in PLAYERS}
def t_commons_video():
    out = {}
    for q in PLAYERS + EVENTS + ['football match goal', 'World Cup newsreel football', 'Agência Brasil futebol']:
        l = commons(q, 'video', 30); out[q] = {'found': len(l), 'titles': [f"{i['title'][5:85]} [{i['lic']}] {round(float(i['sec'] or 0))}s" for i in l[:8]]}
        time.sleep(1)
    return out
def t_archive_org():
    out = {}
    for q in ['universal newsreel soccer', 'world cup 1966 football film', 'hindenburg newsreel', 'titanic newsreel', 'halifax explosion']:
        j = get('https://archive.org/advancedsearch.php', params={'q': f'({q}) AND mediatype:movies', 'fl[]': ['identifier', 'title', 'licenseurl', 'year'], 'rows': 8, 'output': 'json'}).json()['response']
        out[q] = {'found': j['numFound'], 'titles': [f"{d.get('title', '')} [{d.get('licenseurl') or 'NO LICENCE STATED'}]"[:150] for d in j['docs']]}
    j = get('https://archive.org/advancedsearch.php', params={'q': 'collection:universal_newsreels AND hindenburg', 'fl[]': 'identifier', 'rows': 3, 'output': 'json'}).json()['response']['docs']
    if not j: j = get('https://archive.org/advancedsearch.php', params={'q': 'collection:prelinger AND newsreel', 'fl[]': 'identifier', 'rows': 3, 'output': 'json'}).json()['response']['docs']
    m = get(f"https://archive.org/metadata/{j[0]['identifier']}").json()
    f = sorted([x for x in m['files'] if x['name'].endswith('.mp4')], key=lambda x: int(x.get('size', 0)))[0]
    p = save(f"https://archive.org/download/{j[0]['identifier']}/{requests.utils.quote(f['name'])}", 'archive-org.mp4', 60e6)
    return {**out, 'download': {'id': j[0]['identifier'], **probe(p)}}
def t_loc():
    out = {}
    for q in EVENTS + ['soccer']:
        j = get('https://www.loc.gov/photos/', params={'q': q, 'fo': 'json', 'c': 25}).json()
        r = [x for x in j.get('results', []) if x.get('image_url')]
        out[q] = {'found': j.get('pagination', {}).get('of'), 'with_image': len(r), 'titles': [x['title'][:80] for x in r[:4]]}
        if r and 'download' not in out: out['download'] = probe(save(r[0]['image_url'][-1].split('#')[0], 'loc.jpg'))
        time.sleep(4)
    return out
def t_nasa():
    j = get('https://images-api.nasa.gov/search', params={'q': 'challenger disaster', 'media_type': 'video'}).json()['collection']
    return {'found': j['metadata']['total_hits'], 'titles': [i['data'][0]['title'] for i in j['items'][:5]]}
def t_nationaal_archief():
    l = [i for i in commons('Nationaal Archief voetbal Cruijff', 'bitmap', 50)]
    return {'found': len(l), 'licences': sorted({str(i['lic']) for i in l}), 'download': probe(save(l[0]['url'], 'nationaal.jpg')) if l else None}
def t_agencia_brasil():
    l = commons('"Agência Brasil" futebol seleção', 'bitmap', 50)
    return {'found': len(l), 'licences': sorted({str(i['lic']) for i in l}), 'site': S.get('https://agenciabrasil.ebc.com.br/fotos', timeout=30).status_code}
def t_iran_agencies():
    return {q: {'found': len(l := commons(q, 'bitmap', 50)), 'licences': sorted({str(i['lic']) for i in l})} for q in ['Tasnim News football World Cup', 'Mehr News football match', 'Fars News football']}
def t_pexels():
    key = next((x.split('=', 1)[1].strip().strip('"') for x in os.environ.get('ENV_FILE', '').splitlines() if x.startswith('PEXELS_API_KEY=')), '')
    if not key: return {'error': 'no key'}
    j = S.get('https://api.pexels.com/videos/search', params={'query': 'football goal net', 'orientation': 'portrait', 'per_page': 10}, headers={'Authorization': key}, timeout=30).json()
    f = min(j['videos'][0]['video_files'], key=lambda f: abs((f.get('height') or 0) - 1920))
    return {'found': j['total_results'], 'download': probe(save(f['link'], 'pexels.mp4'))}
def t_mixkit():
    h = get('https://mixkit.co/free-stock-video/football/').text
    u = re.findall(r'https://assets\.mixkit\.co/[^"\s]+\.mp4', h)
    return {'found': len(set(u)), 'download': probe(save(u[0], 'mixkit.mp4')) if u else None}
def t_statsbomb():
    b = 'https://raw.githubusercontent.com/statsbomb/open-data/master/data/'
    c = get(b + 'competitions.json').json()
    wc = next(x for x in c if x['competition_name'] == 'FIFA World Cup' and x['season_name'] == '2022')
    m = get(f"{b}matches/{wc['competition_id']}/{wc['season_id']}.json").json()
    f = next(x for x in m if x['competition_stage']['name'] == 'Final')
    e = get(f"{b}events/{f['match_id']}.json").json()
    g = [(x['minute'], x['player']['name'], x['location'], x['shot']['end_location']) for x in e if x['type']['name'] == 'Shot' and x['shot']['outcome']['name'] == 'Goal' and x['period'] < 5]
    return {'competitions': sorted({x['competition_name'] for x in c}), 'final_goals': g}
def t_youtube():
    # Only the channel already confirmed as filming its own CC BY footage, and only public pages.
    def y(*a): return subprocess.run(['yt-dlp', '--no-warnings', '--socket-timeout', '30', *a], capture_output=True, text=True, timeout=240)
    s = y('--flat-playlist', '--print', '%(id)s|%(title)s', 'https://www.youtube.com/@todonoticias/search?query=messi', '--playlist-end', '5')
    ids = [l.split('|')[0] for l in s.stdout.splitlines() if '|' in l]
    out = {'search': s.stdout.splitlines()[:5] or s.stderr[-300:]}
    if ids:
        d = y('--skip-download', '--print', '%(license)s|%(duration)s|%(channel)s', f'https://www.youtube.com/watch?v={ids[0]}')
        out['open_video'] = d.stdout.strip() or d.stderr[-400:]
    return out

report = {}
def run(f):
    t = time.time()
    try: r = f()
    except Exception as e: r = {'error': f'{type(e).__name__}: {e}'[:300]}; traceback.print_exc()
    return f.__name__[2:], {'seconds': round(time.time() - t), 'result': r}
tests = [v for k, v in list(globals().items()) if k.startswith('t_')]
wiki = [f for f in tests if f.__name__ in ('t_commons_players', 't_commons_video', 't_nationaal_archief', 't_agencia_brasil', 't_iran_agencies')]
rest = [f for f in tests if f not in wiki]
with ThreadPoolExecutor(6) as ex:
    a = ex.submit(lambda: [run(f) for f in wiki])   # Commons one at a time: it answers 429 to bursts
    for k, v in list(ex.map(run, rest)) + a.result(): report[k] = v
json.dump(report, open(f'{OUT}/report.json', 'w'), indent=1, ensure_ascii=False)
print(json.dumps(report, indent=1, ensure_ascii=False))
