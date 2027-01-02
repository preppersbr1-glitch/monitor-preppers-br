#!/usr/bin/env python3
"""Gera global.json para a página Monitor Global (voos + conflitos + mercados).

Roda no GitHub Actions a cada 30 min: as APIs de voos (OpenSky, adsb.lol) não
liberam CORS para o navegador e a API geo do GDELT foi desativada, então os dados
são buscados aqui e publicados no branch `data`, lido pela página via
raw.githubusercontent.com.
"""
import csv, io, json, os, sys, time, urllib.parse, urllib.request, zipfile
from datetime import datetime, timedelta, timezone

UA = {'User-Agent': 'monitor-preppers-br (github.com/preppersbr1-glitch/monitor-preppers-br)'}
MAX_CIVIL = 2500        # voos civis enviados ao mapa (amostra)
GDELT_FILES = 48        # 48 x 15 min = últimas 12 horas
MAX_CONFLICTS = 500


def get(url, timeout=60):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def log(*a):
    print(*a, file=sys.stderr)


# ── MERCADOS ──
# Yahoo Finance (gráfico diário de 1 mês): sem chave, mas sem CORS, por isso vem por aqui.
# Índices e futuros têm atraso de ~15 min na fonte, mais até 30 min deste agendamento.
MARKETS = [
    ('brent', 'BZ=F', 'Petróleo Brent', 'US$/barril'),
    ('wti', 'CL=F', 'Petróleo WTI', 'US$/barril'),
    ('gold', 'GC=F', 'Ouro', 'US$/onça'),
    ('silver', 'SI=F', 'Prata', 'US$/onça'),
    ('ibov', '^BVSP', 'Ibovespa', 'pontos'),
    ('spx', '^GSPC', 'S&P 500', 'pontos'),
]
YH = {'User-Agent': 'Mozilla/5.0'}   # com um User-Agent de navegador completo o Yahoo responde 429


def fetch_markets():
    out = []
    for mid, sym, name, unit in MARKETS:
        try:
            q = urllib.parse.quote(sym)
            last_err = None
            for host in ('query1', 'query2'):
                try:
                    req = urllib.request.Request(f'https://{host}.finance.yahoo.com/v8/finance/chart/{q}?range=1mo&interval=1d', headers=YH)
                    with urllib.request.urlopen(req, timeout=30) as r:
                        res = json.load(r)['chart']['result'][0]
                    break
                except Exception as e:
                    last_err = e
            else:
                raise last_err
            meta = res['meta']
            ts = res.get('timestamp') or []
            closes = res['indicators']['quote'][0].get('close') or []
            pts = [(t, c) for t, c in zip(ts, closes) if c is not None]
            price = meta.get('regularMarketPrice') or (pts[-1][1] if pts else None)
            if price is None:
                raise ValueError('sem preço')
            t = meta.get('regularMarketTime') or (pts[-1][0] if pts else 0)
            # fechamento anterior = último ponto de um dia ANTERIOR ao do preço atual
            day = datetime.fromtimestamp(t, timezone.utc).date()
            prev = next((c for tt, c in reversed(pts) if datetime.fromtimestamp(tt, timezone.utc).date() < day), None)
            out.append({'id': mid, 'name': name, 'unit': unit, 'cur': meta.get('currency'),
                        'price': round(price, 2), 'prev': round(prev, 2) if prev else None,
                        'chg': round((price / prev - 1) * 100, 2) if prev else None,
                        'time': t * 1000, 'spark': [round(c, 2) for _, c in pts[-30:]]})
        except Exception as e:
            log('mercado falhou:', sym, e)
    return out


# ── VOOS ──
def fetch_flights():
    mil = {}
    try:
        for a in json.loads(get('https://api.adsb.lol/v2/mil')).get('ac', []):
            if a.get('lat') is not None and a.get('lon') is not None:
                mil[a['hex'].lower()] = a
    except Exception as e:
        log('adsb.lol mil falhou:', e)

    items, seen = [], set()
    states = []
    try:
        states = json.loads(get('https://opensky-network.org/api/states/all', 90)).get('states') or []
    except Exception as e:
        log('OpenSky falhou:', e)

    civil = [s for s in states if s[6] is not None and s[5] is not None and not s[8] and s[0] not in mil]
    step = max(1, len(civil) // MAX_CIVIL)
    for s in civil[::step]:
        # [lat, lon, callsign, país/tipo, altitude m, velocidade km/h, rumo, militar]
        items.append([round(s[6], 3), round(s[5], 3), (s[1] or '').strip(), s[2] or '',
                      round(s[7]) if s[7] else None, round(s[9] * 3.6) if s[9] else None, round(s[10] or 0), 0])
    for hx, a in mil.items():
        alt = a.get('alt_baro')
        items.append([round(a['lat'], 3), round(a['lon'], 3), (a.get('flight') or a.get('r') or '').strip(),
                      a.get('t') or '', round(alt * 0.3048) if isinstance(alt, (int, float)) else None,
                      round(a['gs'] * 1.852) if a.get('gs') else None, round(a.get('track') or 0), 1])
    src = [n for n, ok in (('OpenSky', states), ('adsb.lol', mil)) if ok]
    return {'source': ' + '.join(src), 'total': len(states) + len(mil), 'military': len(mil), 'items': items}


# ── CONFLITOS (GDELT 2.0 events) ──
# Só conflito armado: nada de crime comum ou ação policial local.
# Códigos CAMEO que por si só já são militares (artilharia/tanques, ataque aéreo, violação de cessar-fogo,
# atentados a bomba, violência em massa); os demais (uso de força, tiroteio, agressão, sequestro) só
# entram com militares, rebeldes, insurgentes ou separatistas entre os atores.
HEAVY = {'194', '195', '1951', '1952', '196', '1831', '1832', '1833', '1834', '200', '201', '202', '203', '204'}
MILITARY_POSTURE = {'150', '152', '154'}   # demonstração de força, alerta militar, mobilização de tropas
ARMED = {'MIL', 'REB', 'INS', 'SEP'}
IRREGULAR = {'REB', 'INS', 'SEP'}
LAW = {'COP', 'CRM', 'JUD'}                 # polícia, criminosos, judiciário
SEVERITY = {'terrorism': 5, 'war': 4, 'explosion': 3, 'attack': 2, 'military': 1}


def category(r):
    root, code = r[28], r[26]
    actors = {r[12], r[13], r[14], r[22], r[23], r[24]} - {''}
    armed, law = bool(actors & ARMED), bool(actors & LAW)
    if root == '15':
        return 'military' if code in MILITARY_POSTURE and not law else None
    if root not in ('18', '19', '20'):
        return None
    if law and code not in HEAVY and not actors & IRREGULAR:
        return None
    if code not in HEAVY and not armed:
        return None
    if code.startswith('183'):
        return 'explosion'
    return {'20': 'terrorism', '19': 'war', '18': 'attack'}[root]


def fetch_conflicts():
    last = get('http://data.gdeltproject.org/gdeltv2/lastupdate.txt', 30).decode().split()[2]
    ts = datetime.strptime(last.rsplit('/', 1)[1][:14], '%Y%m%d%H%M%S').replace(tzinfo=timezone.utc)
    spots = {}
    ok = 0
    for i in range(GDELT_FILES):
        stamp = (ts - timedelta(minutes=15 * i)).strftime('%Y%m%d%H%M%S')
        try:
            z = zipfile.ZipFile(io.BytesIO(get(f'http://data.gdeltproject.org/gdeltv2/{stamp}.export.CSV.zip', 60)))
            raw = z.read(z.namelist()[0]).decode('utf-8', 'ignore')
            ok += 1
        except Exception as e:
            log('GDELT', stamp, 'falhou:', e)
            continue
        for r in csv.reader(io.StringIO(raw), delimiter='\t'):
            if len(r) < 61:
                continue
            cat = category(r)
            if not cat or not r[56] or not r[57]:
                continue
            try:
                lat, lon, mentions = float(r[56]), float(r[57]), int(r[31] or 1)
            except ValueError:
                continue
            key = (round(lat, 1), round(lon, 1))
            s = spots.setdefault(key, {'lat': key[0], 'lon': key[1], 'name': r[52], 'cat': cat,
                                       'events': 0, 'mentions': 0, 'url': r[60], 'top': 0})
            s['events'] += 1
            s['mentions'] += mentions
            if SEVERITY[cat] > SEVERITY[s['cat']]:
                s['cat'] = cat
            if mentions > s['top']:
                s['top'], s['url'], s['name'] = mentions, r[60], r[52] or s['name']
    top = sorted(spots.values(), key=lambda s: s['mentions'], reverse=True)[:MAX_CONFLICTS]
    for s in top:
        del s['top']
    return {'hours': ok * 15 / 60, 'items': top}


def main(out):
    data = {'updated': int(time.time() * 1000)}
    try:
        data['flights'] = fetch_flights()
    except Exception as e:
        log('voos falharam:', e)
    try:
        data['conflicts'] = fetch_conflicts()
    except Exception as e:
        log('conflitos falharam:', e)
    try:
        data['markets'] = fetch_markets()
    except Exception as e:
        log('mercados falharam:', e)
    with open(out, 'w') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    # cópia leve só com os mercados, lida pela página inicial
    with open(os.path.join(os.path.dirname(out), 'mercados.json'), 'w') as f:
        json.dump({'updated': data['updated'], 'markets': data.get('markets') or []}, f, ensure_ascii=False, separators=(',', ':'))
    fl, cf = data.get('flights', {}), data.get('conflicts', {})
    log(f"voos: {len(fl.get('items', []))} ({fl.get('military', 0)} militares) | conflitos: {len(cf.get('items', []))} locais em {cf.get('hours', 0)}h | mercados: {len(data.get('markets') or [])}")
    if not fl.get('items') and not cf.get('items'):
        sys.exit(1)


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'global.json')
