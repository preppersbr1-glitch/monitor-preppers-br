#!/usr/bin/env python3
"""Gera blog.json para a página Blog do Monitor (posts do blog Preppers BR no Wix).

Roda no GitHub Actions: lê a lista de posts do sitemap do blog (o feed RSS do Wix
pula alguns posts) e o título, resumo, data e capa de cada post nas tags og: da
página do post, e publica o resultado no branch `blog-data`, lido pela página
blog.html via raw.githubusercontent.com. O Wix não libera CORS, por isso a
leitura é feita aqui e não no navegador.
"""
import html, json, re, sys, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

SITE = 'https://preppersbr.wixsite.com/preppersbr-blog'
SITEMAP = SITE + '/blog-posts-sitemap.xml'   # lista completa dos posts
FEED = SITE + '/blog-feed.xml'               # o feed do Wix pula alguns posts: só reforça os resumos
UA = {'User-Agent': 'Mozilla/5.0 (compatible; monitor-preppers-br; +https://preppersbr.com)'}
MAX_POSTS = 30
SM = '{http://www.sitemaps.org/schemas/sitemap/0.9}'


def get(url, timeout=30):
    # os links dos posts podem vir com acentos: codifica o que ainda não estiver codificado
    req = urllib.request.Request(urllib.parse.quote(url, safe=':/?&=%#'), headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def log(*a):
    print(*a, file=sys.stderr)


def texto(v):
    """Tira tags e entidades HTML de um campo."""
    v = re.sub(r'<[^>]+>', ' ', v or '')
    return re.sub(r'\s+', ' ', html.unescape(v)).strip()


def iso(dt):
    return dt.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def metas(pagina):
    """Tags <meta property|name=... content=...> da página do post."""
    m = {}
    for tag in re.findall(r'<meta\b[^>]*>', pagina, re.I):
        k = re.search(r'(?:property|name)=["\']([^"\']+)["\']', tag, re.I)
        v = re.search(r'content=["\']([^"\']*)["\']', tag, re.I)
        if k and v and k.group(1).lower() not in m:
            m[k.group(1).lower()] = html.unescape(v.group(1))
    return m


def ler_sitemap(xml_bytes):
    raiz = ET.fromstring(xml_bytes)
    urls = []
    for u in raiz.iter(SM + 'url'):
        loc = (u.findtext(SM + 'loc') or '').strip()
        if loc.startswith(SITE + '/post/'):
            urls.append((u.findtext(SM + 'lastmod') or '', loc))
    urls.sort(reverse=True)
    return [loc for _, loc in urls]


def ler_feed(xml_bytes):
    """Posts do feed RSS, por link."""
    raiz = ET.fromstring(xml_bytes)
    posts = {}
    for item in raiz.iter('item'):
        link = (item.findtext('link') or '').strip()
        titulo = texto(item.findtext('title'))
        if not link.startswith('https://') or not titulo:
            continue
        data = ''
        try:
            data = iso(parsedate_to_datetime(item.findtext('pubDate') or ''))
        except Exception:
            pass
        posts[link] = {'titulo': titulo, 'resumo': texto(item.findtext('description'))[:600], 'link': link, 'data': data, 'imagem': ''}
    return posts


def ler_post(link):
    m = metas(get(link, timeout=20).decode('utf-8', 'replace'))
    data = ''
    try:
        data = iso(datetime.fromisoformat(m.get('article:published_time', '').replace('Z', '+00:00')))
    except Exception:
        pass
    img = m.get('og:image', '')
    return {
        'titulo': texto(m.get('og:title') or m.get('twitter:title')),
        'resumo': texto(m.get('og:description') or m.get('twitter:description') or m.get('description'))[:600],
        'link': link,
        'data': data,
        'imagem': img if img.startswith('https://') else '',
    }


def mesmo(a, b):
    """Compara links mesmo quando um vem com acentos e o outro codificado (%C3%A9)."""
    return urllib.parse.unquote(a) == urllib.parse.unquote(b)


def main(saida):
    try:
        feed = ler_feed(get(FEED))
    except Exception as e:
        log('feed', e)
        feed = {}
    try:
        links = ler_sitemap(get(SITEMAP))[:MAX_POSTS]
    except Exception as e:
        log('sitemap', e)
        links = list(feed)[:MAX_POSTS]
    posts = []
    for link in links:
        do_feed = next((p for k, p in feed.items() if mesmo(k, link)), None)
        try:
            p = ler_post(link)
        except Exception as e:
            log('post', link, e)
            p = None
        if do_feed:   # completa o que faltou na página com o que veio no feed
            p = p or dict(do_feed)
            for k in ('titulo', 'resumo', 'data'):
                p[k] = p[k] or do_feed[k]
        if p and p['titulo']:
            posts.append(p)
    posts.sort(key=lambda p: p['data'], reverse=True)
    if not posts:
        raise SystemExit('nenhum post lido: nada publicado')
    dados = {'atualizado': iso(datetime.now(timezone.utc)), 'fonte': SITE, 'posts': posts}
    with open(saida, 'w', encoding='utf-8') as f:
        json.dump(dados, f, ensure_ascii=False, indent=1)
    log(len(posts), 'posts,', sum(1 for p in posts if p['imagem']), 'com capa,', sum(1 for p in posts if not p['data']), 'sem data')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'blog.json')
