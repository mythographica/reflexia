"""Moonshot native search/fetch helpers for host bridge (sk- API key, no OAuth)."""
import json
from urllib.parse import urlsplit

from server_agent import curl_https


def moonshot_search(query, api_key, model_url, max_results=10):
    if not isinstance(query, str) or not query.strip():
        return {'ok': False, 'error': 'Empty search query'}
    base = model_url.rstrip('/')
    if base.endswith('/chat/completions'):
        base = base[:-len('/chat/completions')]
    url = base + '/search'
    body = json.dumps({'text_query': query.strip()[:300], 'search_mode': 'links'}).encode('utf-8')
    st, _, resp, _ = curl_https(url, 'Authorization', 'Bearer ' + api_key, body)
    if st != 200:
        return {'ok': False, 'error': 'search HTTP ' + str(st), 'fallbackNeeded': True}
    try:
        data = json.loads(resp.decode('utf-8'))
    except (ValueError, UnicodeDecodeError) as e:
        return {'ok': False, 'error': 'search non-JSON response: ' + str(e)[:120], 'fallbackNeeded': True}
    raw = data.get('search_results') if isinstance(data, dict) else None
    out = []
    for r in (raw if isinstance(raw, list) else [])[:max_results]:
        if not isinstance(r, dict):
            continue
        snippet = r.get('snippet') or (r.get('content') or '')[:1500]
        item = {'title': str(r.get('title') or '')[:200], 'url': str(r.get('url') or '')[:500],
                'snippet': str(snippet)[:1500]}
        if r.get('site_name'):
            item['site'] = str(r['site_name'])[:80]
        if r.get('date'):
            item['date'] = str(r['date'])[:40]
        out.append(item)
    return {'ok': True, 'query': query[:200], 'count': len(out), 'results': out}


def moonshot_fetch(url, api_key, model_url):
    u = urlsplit(url) if isinstance(url, str) else None
    if not u or u.scheme not in ('https', 'http') or not u.hostname or u.username or u.password or len(url) > 1500:
        return {'ok': False, 'error': 'Invalid fetch URL (http/https only, no embedded credentials)'}
    base = model_url.rstrip('/')
    if base.endswith('/chat/completions'):
        base = base[:-len('/chat/completions')]
    fetch_url = base + '/fetch'
    body = json.dumps({'url': url}).encode('utf-8')
    st, _, resp, _ = curl_https(fetch_url, 'Authorization', 'Bearer ' + api_key, body)
    if st != 200:
        return {'ok': False, 'error': 'Moonshot fetch HTTP ' + str(st), 'fallbackNeeded': True}
    try:
        data = json.loads(resp.decode('utf-8'))
    except (ValueError, UnicodeDecodeError) as e:
        return {'ok': False, 'error': 'fetch non-JSON response: ' + str(e)[:120], 'fallbackNeeded': True}
    md = ''
    if isinstance(data, dict):
        md = data.get('markdown') or data.get('content') or ''
    return {'ok': True, 'url': url, 'chars': min(len(md), 60000), 'markdown': md[:60000]}
