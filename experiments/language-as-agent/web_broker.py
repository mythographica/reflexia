"""Host-brokered read-only HTTPS fetch for k185 (SSRF-guarded, no secrets forwarded).

k185's container stays network_mode: none. Only host bridge calls this with a
model-requested URL string. Restrictions:
- scheme https only (except loopback tests with allow_local=True)
- resolves host and requires global public IPs (blocks private/loopback/link-local/
  metadata 169.254.169.254/CGNAT)
- redirects handled manually up to 2 hops, each target re-validated
- max-time 15s per request, body capped at 96 KB, HTML converted to plain text
- NO cookies, Authorization, or any host headers passed
"""
import html
import ipaddress
import json
import re
import socket
import subprocess
import tempfile
import os
from urllib.parse import urljoin, urlsplit


def is_public_ip(ip_str):
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if not ip.is_global:
        return False
    # Extra guard: CGNAT 100.64.0.0/10 and link-local even if is_global behaved oddly
    if isinstance(ip, ipaddress.IPv4Address):
        if ip in ipaddress.ip_network('100.64.0.0/10') or ip in ipaddress.ip_network('169.254.0.0/16'):
            return False
    return True


def validate_url(url, allow_local=False):
    if not isinstance(url, str) or len(url) > 2000:
        raise ValueError('Invalid URL')
    u = urlsplit(url)
    allowed_schemes = ('https', 'http') if allow_local else ('https',)
    if u.scheme not in allowed_schemes:
        raise ValueError('Only https URLs allowed')
    if not u.hostname or u.username is not None or u.password is not None:
        raise ValueError('Invalid host or credentials in URL')
    host = u.hostname
    # Block obvious metadata/localhost hostnames outright unless allow_local
    if not allow_local and host.lower() in ('localhost', 'localhost.localdomain', 'metadata.google.internal'):
        raise ValueError('Host not allowed')
    infos = socket.getaddrinfo(host, u.port or (443 if u.scheme == 'https' else 80), type=socket.SOCK_STREAM)
    ips = {info[4][0] for info in infos}
    if not ips:
        raise ValueError('No IP addresses for host')
    for ip in ips:
        if allow_local:
            if not (is_public_ip(ip) or ipaddress.ip_address(ip).is_loopback):
                raise ValueError('Non-public/non-loopback IP not allowed: ' + ip)
        elif not is_public_ip(ip):
            raise ValueError('Non-public IP not allowed: ' + ip)
    return u.geturl()


def html_to_text(raw_html):
    text = re.sub(r'(?is)<(script|style|noscript|svg)\b[^>]*>.*?</\1>', ' ', raw_html)
    title_m = re.search(r'(?is)<title[^>]*>(.*?)</title>', raw_html)
    title = html.unescape(re.sub(r'<[^>]+>', ' ', title_m.group(1))).strip() if title_m else ''
    text = re.sub(r'(?i)<br\s*/?>|</(p|div|li|h[1-6]|tr|section|article)>', '\n', text)
    text = re.sub(r'<[^>]+>', ' ', text)
    text = html.unescape(text)
    text = re.sub(r'[ \t]+', ' ', text)
    text = re.sub(r'\n\s*\n+', '\n', text).strip()
    if title and title not in text[:200]:
        text = title + '\n' + text
    return text


def web_fetch(start_url, allow_local=False, max_chars=7000):
    url = validate_url(start_url, allow_local=allow_local)
    for hop in range(3):
        # Use header dump to temp file so binary bodies can't confuse trailing marker parsing
        hdr_fd, hdr_path = tempfile.mkstemp(prefix='k185-web-hdr-', dir=os.environ.get('K185_TMPDIR') or None)
        os.close(hdr_fd)
        fd, cfg_path = tempfile.mkstemp(prefix='k185-web-cfg-', dir=os.environ.get('K185_TMPDIR') or None)
        try:
            with os.fdopen(fd, 'w') as cfg:
                os.chmod(cfg_path, 0o600)
                cfg.write('header = "Accept: text/html,text/plain,application/json;q=0.8"\n')
                cfg.write('header = "User-Agent: Reflexia-k185-web/1.0"\n')
            args = ['curl', '-sS', '--proto', '=https' if url.startswith('https:') else '=http',
                    '--max-redirs', '0', '-D', hdr_path, '-o', '-', '-H', 'Expect:',
                    '--connect-timeout', '8', '--max-time', '15', '--max-filesize', '131072',
                    '-K', cfg_path, url]
            proc = subprocess.run(args, capture_output=True, timeout=22)
            body = proc.stdout[:98304]
            with open(hdr_path, 'rb') as hf:
                hdr_raw = hf.read().decode('iso-8859-1', 'replace')
        finally:
            for p in (cfg_path, hdr_path):
                try:
                    os.unlink(p)
                except OSError:
                    pass
        # Find last HTTP status block in headers
        blocks = hdr_raw.split('\r\n\r\n')
        last_block = ''
        for b in reversed(blocks):
            if b.strip().startswith('HTTP/'):
                last_block = b
                break
        lines = last_block.split('\r\n') if last_block else []
        status = int(lines[0].split()[1]) if lines and len(lines[0].split()) > 1 and lines[0].split()[1].isdigit() else 0
        location = None
        for ln in lines[1:]:
            if ln.lower().startswith('location:'):
                location = ln.split(':', 1)[1].strip()
        if status in (301, 302, 303, 307, 308) and location:
            next_url = urljoin(url, location)
            url = validate_url(next_url, allow_local=allow_local)
            continue
        # Text extraction: decode utf-8 with replacement
        text = html_to_text(body.decode('utf-8', 'replace'))
        return {'ok': proc.returncode == 0 and 200 <= status < 300, 'status': status,
                'url': url, 'chars': min(len(text), max_chars), 'text': text[:max_chars]}
    raise ValueError('Too many redirects')
