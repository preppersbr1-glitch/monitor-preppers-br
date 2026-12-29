#!/usr/bin/env python3
"""Gera blog.json para a página Blog do Monitor (posts do blog Preppers BR no Wix).

Roda no GitHub Actions: lê o feed RSS público do blog e a imagem de capa de cada
post (og:image da página do post) e publica o resultado no branch `blog-data`,
lido pela página blog.html via raw.githubusercontent.com. O Wix não libera CORS
para o feed, por isso a leitura é feita aqui e não no navegador.
"""
import html, json, re, sys, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

FEED = 'https://preppersbr.wixsite.com/preppersbr-blog/blog-feed.xml'
UA = {'User-Agent': 'Mozilla/5.0 (compatible; monitor-preppers-br; +https://preppersbr.com)'}
MAX_POSTS = 30
MAX_CAPAS = 30          # páginas de post lidas para achar a capa


def get(url, timeout=30):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def log(*a):
    print(*a, file=sys.stderr)


def texto(v):
    """Tira tags e entidades HTML de um campo do feed."""
    v = re.sub(r'<[^>]+>', ' ', v or '')
    return re.sub(r'\s+', ' ', html.unescape(v)).strip()


def capa(link):
    try:
        pagina = get(link, timeout=20).decode('utf-8', 'replace')
    except Exception as e:
        log('capa', link, e)
        return ''
    m = re.search(r'<meta[^>]+property=["\']og:image["\'][^>]*>', pagina, re.I)
    if not m:
        return ''
    c = re.search(r'content=["\']([^"\']+)["\']', m.group(0), re.I)
    url = html.unescape(c.group(1)) if c else ''
    return url if url.startswith('https://') else ''


def ler_feed(xml_bytes):
    raiz = ET.fromstring(xml_bytes)
    posts = []
    for item in raiz.iter('item'):
        link = (item.findtext('link') or '').strip()
        titulo = texto(item.findtext('title'))
        if not link.startswith('https://') or not titulo:
            continue
        data = ''
        try:
            data = parsedate_to_datetime(item.findtext('pubDate') or '').astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        except Exception:
            pass
        posts.append({
            'id': (item.findtext('guid') or link).strip(),
            'titulo': titulo,
            'resumo': texto(item.findtext('description'))[:600],
            'link': link,
            'data': data,
            'imagem': '',
        })
    posts.sort(key=lambda p: p['data'], reverse=True)
    return posts[:MAX_POSTS]


def main(saida):
    posts = ler_feed(get(FEED))
    if not posts:
        raise SystemExit('feed sem posts: nada publicado')
    for p in posts[:MAX_CAPAS]:
        p['imagem'] = capa(p['link'])
    dados = {
        'atualizado': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'fonte': FEED,
        'posts': posts,
    }
    with open(saida, 'w', encoding='utf-8') as f:
        json.dump(dados, f, ensure_ascii=False, indent=1)
    log(len(posts), 'posts,', sum(1 for p in posts if p['imagem']), 'com capa')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'blog.json')
