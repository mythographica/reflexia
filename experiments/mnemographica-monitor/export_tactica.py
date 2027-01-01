#!/usr/bin/env python3
"""Export k185's persisted Mnemonica type specs into lethe format 1.2 .tactica/.

Reads ONLY worker snapshot specs on host (k185-direct-mnemonica.json + selfExt
block of k185-MEMORY.md). Never writes raw memory text, handler source, or raw
instance args into output — only type names, lineage fullPaths, field/method
names, native operator-graph AST summaries, and sanitized instance counts.
Pure stdlib. Writes atomically via tmp + os.replace.
"""
import json
import os
import re
import sys
import time
from pathlib import Path

STATE_DIR = Path(os.environ.get('K185_STATE_DIR', './k185-state'))
TUNNEL_UNIT = os.environ.get('K185_TUNNEL_UNIT', '')  # optional systemd tunnel unit for URL mirror
SELF_START = '<!-- K185_SELF_EXT_JSON_START -->'
SELF_END = '<!-- K185_SELF_EXT_JSON_END -->'


def load_json(path, fallback):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except Exception:
        return fallback


def load_self_ext(mem_path):
    try:
        s = Path(mem_path).read_text(encoding='utf-8')
        i, j = s.find(SELF_START), s.find(SELF_END)
        if i >= 0 and j > i:
            return json.loads(s[i + len(SELF_START):j].strip())
    except Exception:
        pass
    return {}


def bare_name(name):
    s = str(name or 'Type')
    return s.split('.')[-1] or 'Type'


def strip_root_prefix(p):
    s = str(p or '').strip()
    if s.startswith('Root.'):
        return s[5:]
    if s == 'Root':
        return ''
    return s


def handler_field_names(handler, methods):
    names = []
    seen = set()
    src = handler if isinstance(handler, str) else ''
    m = re.search(r'return\s*\{([^{}]{0,3000})\}', src)
    if m:
        body = m.group(1)
        for km in re.finditer(r'(?:^|[,\s])([A-Za-z_$][\w$]*)\s*:', body):
            k = km.group(1)
            if k not in seen:
                seen.add(k)
                names.append((k, 'field'))
    meth = methods
    if isinstance(meth, str):
        try:
            meth = json.loads(meth)
        except Exception:
            meth = {}
    if isinstance(meth, dict):
        for mk in meth.keys():
            k = str(mk)
            if k and k not in seen:
                seen.add(k)
                names.append((k, 'method'))
    return names


def build_tactica(out_dir):
    ds = load_json(STATE_DIR / 'k185-direct-mnemonica.json', {})
    se = load_self_ext(STATE_DIR / 'k185-MEMORY.md')

    records = {}
    # Direct Mnemonica types first, native C++ graph types merged by path, then selfExt async types.
    for t in ds.get('types', []) or []:
        if not isinstance(t, dict):
            continue
        nm = bare_name(t.get('name'))
        key = (str(t.get('parent') or 'Root'), nm)
        records[key] = {
            'name': nm, 'parentRaw': str(t.get('parent') or 'Root'),
            'handler': t.get('handler'), 'methods': t.get('methods'),
            'nativeGraph': None, 'isAsync': False, 'extra': []
        }

    for g in ds.get('nativeGraphs', []) or []:
        if not isinstance(g, dict):
            continue
        nm = bare_name(g.get('name'))
        key = (str(g.get('parent') or 'Root'), nm)
        rec = records.setdefault(key, {
            'name': nm, 'parentRaw': str(g.get('parent') or 'Root'),
            'handler': None, 'methods': None, 'nativeGraph': None,
            'isAsync': False, 'extra': []
        })
        rec['nativeGraph'] = {'field': g.get('field'), 'graph': g.get('graph')}

    for t in se.get('types', []) or []:
        if not isinstance(t, dict):
            continue
        nm = bare_name(t.get('name'))
        key = (str(t.get('parent') or 'Root'), nm)
        rec = records.setdefault(key, {
            'name': nm, 'parentRaw': str(t.get('parent') or 'Root'),
            'handler': t.get('handler'), 'methods': t.get('methods'),
            'nativeGraph': None, 'isAsync': True, 'extra': []
        })
        rec['isAsync'] = True

    # Multi-pass fullPath resolution against parent paths ('Root', 'Root.X', or bare dotted fullPath).
    fullpaths = {}  # key -> fullPath
    for _ in range(10):
        changed = False
        known_by_path = {}
        for k, fp in fullpaths.items():
            known_by_path[fp] = fp
            known_by_path['Root.' + fp] = fp
        for key, rec in records.items():
            pr = rec['parentRaw']
            if pr in ('Root', '', 'K185Space'):
                fp = rec['name']
            elif pr in known_by_path:
                fp = known_by_path[pr] + '.' + rec['name']
            else:
                ps = strip_root_prefix(pr)
                if ps in known_by_path:
                    fp = known_by_path[ps] + '.' + rec['name']
                else:
                    fp = ps + '.' + rec['name'] if ps else rec['name']
            if fullpaths.get(key) != fp:
                fullpaths[key] = fp
                changed = True
        if not changed:
            break

    # Resolve parent fullPath cleanly (parent == None if root-level or unresolved outside map).
    known_fps = set(fullpaths.values())
    entries = []
    by_fp = {}
    for idx, (key, rec) in enumerate(sorted(records.items(), key=lambda kv: fullpaths[kv[0]])):
        fp = fullpaths[key]
        pr = rec['parentRaw']
        if pr in ('Root', '', 'K185Space'):
            parent_fp = None
        else:
            p1 = strip_root_prefix(pr)
            if p1 in known_fps and p1 != fp:
                parent_fp = p1
            elif pr in known_fps and pr != fp:
                parent_fp = pr
            else:
                parent_fp = None
                fp_root = rec['name']
                # Keep consistent fullPath if treated as root
                by_fp.pop(fp, None)
                fullpaths[key] = fp_root
                fp = fp_root
        if fp in by_fp:
            # Merge into existing path entry (e.g. nativeGraph overlapping direct type name).
            existing = by_fp[fp]
            existing['native'] = existing['native'] or rec['nativeGraph']
            for f in build_fields(rec):
                if f['name'] not in {x['name'] for x in existing['fields']}:
                    existing['fields'].append(f)
            continue
        fields = build_fields(rec)
        ent = {
            'name': rec['name'], 'fullPath': fp, 'parent': parent_fp,
            'location': f'k185.json:{idx + 1}:1',
            'fields': fields, 'isAsync': rec.get('isAsync', False),
            'native': rec.get('nativeGraph')
        }
        by_fp[fp] = ent
        entries.append(ent)

    # Link hierarchy children after any merges using final parent pointers that exist in node_by_fp.
    node_by_fp = {e['fullPath']: {'name': e['name'], 'fullPath': e['fullPath'], 'location': e['location'], 'children': []} for e in entries}
    for e in entries:
        pf = e['parent']
        if pf and pf in node_by_fp and pf != e['fullPath']:
            node_by_fp[pf]['children'].append(node_by_fp[e['fullPath']])
        else:
            e['parent'] = None
    root_nodes = [node_by_fp[e['fullPath']] for e in entries if e['parent'] is None]

    def sort_tree(nodes):
        nodes.sort(key=lambda n: n['fullPath'])
        for n in nodes:
            sort_tree(n['children'])
        return nodes

    hierarchy = {'version': '1.2', 'roots': sort_tree(root_nodes)}
    definitions = {
        'version': '1.2',
        'definitions': {
            e['fullPath']: {
                'name': e['name'],
                'location': e['location'],
                'kind': 'define',
                'parent': e['parent'],
                'strictChain': True,
                'blockErrors': False,
                'fields': e['fields'],
            }
            for e in entries
        }
    }
    collections = {
        'version': '1.2',
        'collections': [{'id': None, 'name': 'defaultTypes', 'location': None, 'language': 'typescript'}]
    }

    # Map instance type paths to known fullPaths for construction census.
    path_index = {}
    for e in entries:
        path_index[e['fullPath']] = e['fullPath']
        path_index['Root.' + e['fullPath']] = e['fullPath']
        path_index[e['name']] = e['fullPath']

    usages = {}
    all_instances = list(ds.get('instances', []) or []) + list(se.get('instances', []) or [])
    for inst in all_instances:
        if not isinstance(inst, dict):
            continue
        itype = str(inst.get('type') or '')
        fp = path_index.get(itype) or path_index.get(strip_root_prefix(itype))
        if not fp or fp not in by_fp:
            continue
        iid = re.sub(r'[^A-Za-z0-9_-]', '', str(inst.get('id') or 'inst'))[:60] or 'inst'
        short = by_fp[fp]['name']
        usages.setdefault(fp, []).append({
            'location': 'k185.json:1:1',
            'kind': 'instantiation',
            'code': f'new {short}()  // instance {iid}',
            'constructorText': short,
            'holderScopeId': 'k185-worker'
        })

    usages_file = {'version': '1.2', 'usages': usages}

    out = Path(out_dir)
    tactica_dir = out / '.tactica'
    tactica_dir.mkdir(parents=True, exist_ok=True)
    for fname, payload in (
        ('hierarchy.json', hierarchy),
        ('definitions.json', definitions),
        ('collections.json', collections),
        ('usages.json', usages_file),
    ):
        tmp = tactica_dir / (fname + '.tmp')
        tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
        os.replace(tmp, tactica_dir / fname)
    summary = {
        'types': len(entries),
        'links': sum(1 for e in entries if e['parent']),
        'instancesReferenced': sum(len(v) for v in usages.values()),
        'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    }
    print(json.dumps(summary), flush=True)
    return summary


def write_current_url(out_dir):
    """Optionally mirror verified-live tunnel URL into shared folder (no-op unless K185_TUNNEL_UNIT set).

    Only runs when env K185_TUNNEL_UNIT names a systemd service, that unit is active, and the
    candidate URL answers /meta.json with HTTP 200 (curl probe with X-Pinggy-No-Screen skips
    tunnel provider's browser interstitial). Removes stale CURRENT-URL.txt when reconnecting.
    """
    import subprocess
    if not TUNNEL_UNIT:
        return
    p = Path(out_dir).parent / 'CURRENT-URL.txt'
    try:
        active = subprocess.run(
            ['systemctl', 'is-active', TUNNEL_UNIT],
            capture_output=True, text=True, timeout=10,
        ).stdout.strip() == 'active'
        url = None
        if active:
            r = subprocess.run(
                ['journalctl', '-u', TUNNEL_UNIT, '--no-pager', '-n', '80'],
                capture_output=True, timeout=10,
            )
            matches = re.findall(
                r'https://[a-z0-9-]+\.free\.pinggy\.net',
                r.stdout.decode('utf-8', 'replace'),
            )
            if matches:
                cand = matches[-1]
                probe = subprocess.run(
                    ['curl', '-fsS', '-H', 'X-Pinggy-No-Screen: true', '-o', '/dev/null',
                     '--max-time', '8', cand + '/meta.json'],
                    capture_output=True, timeout=12,
                )
                if probe.returncode == 0:
                    url = cand
        if url:
            tmp = Path(str(p) + '.tmp')
            tmp.write_text(url + '\n', encoding='utf-8')
            os.chmod(tmp, 0o644)
            os.replace(tmp, p)
        elif p.exists():
            p.unlink()
    except Exception:
        pass


def build_fields(rec):
    fields = []
    seen = set()
    for fname, ftype in handler_field_names(rec.get('handler'), rec.get('methods')):
        if fname not in seen:
            seen.add(fname)
            label = 'async method' if rec.get('isAsync') and ftype == 'method' else ftype
            fields.append({'name': fname, 'type': label, 'optional': False})
    ng = rec.get('nativeGraph')
    if isinstance(ng, dict) and ng.get('field'):
        fn = str(ng['field'])
        gtxt = json.dumps(ng.get('graph'), separators=(',', ':'), ensure_ascii=False)
        if fn not in seen:
            seen.add(fn)
            fields.append({'name': fn, 'type': 'native graph: ' + gtxt[:200], 'optional': False})
    return fields


if __name__ == '__main__':
    out_dir = sys.argv[1] if len(sys.argv) > 1 else os.environ.get('TACTICA_OUT_DIR', 'tactica-src')
    loop_s = 0
    if '--loop' in sys.argv:
        i = sys.argv.index('--loop')
        loop_s = float(sys.argv[i + 1]) if len(sys.argv) > i + 1 else 10.0
    while True:
        try:
            build_tactica(out_dir)
            write_current_url(out_dir)
        except Exception as e:
            print('export error: ' + type(e).__name__ + ': ' + str(e)[:200], flush=True)
        if not loop_s:
            break
        time.sleep(loop_s)
