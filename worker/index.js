/**
 * 慢听 ManTing · 音频 / 接口代理（Cloudflare Worker）
 *
 * 用途：浏览器有跨域限制，第三方音频直链与部分接口不能直接拉取。
 * 该 Worker 只做一件事：把请求转发出去，并补上 CORS 与必要的 Referer/UA，
 * 同时透传 Range 头（音频拖动进度必须）。
 *
 * 用法：GET /?url=<encodeURIComponent(目标地址)>
 */

const ALLOWED_HOSTS = [
  'music.163.com',
  'music-api.gdstudio.xyz',
  'music.126.net',
  'kuwo.cn',
  'kugou.com',
  'kgcdn.com',
  'kgimg.com',
  'qq.com',
  'gtimg.cn',
  'migu.cn',
  'itunes.apple.com',
  'api.audius.co',
  'audius.co',
  'ccmixter.org',
  'radio-browser.info',
  'lrclib.net',
  'music.888706.xyz',
  'kxwa.top'
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Access-Control-Max-Age': '86400'
};

function allowed(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return ALLOWED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch (e) {
    return false;
  }
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const reqUrl = new URL(request.url);
    const target = reqUrl.searchParams.get('url');

    if (!target) {
      return new Response(JSON.stringify({ ok: true, hint: '用法：/?url=<目标地址>' }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
      });
    }

    if (!allowed(target)) {
      return new Response(JSON.stringify({ ok: false, error: '目标域名不在白名单内' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
      });
    }

    const headers = new Headers();
    const ua = request.headers.get('X-MT-UA');
    headers.set(
      'User-Agent',
      ua ||
        'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36'
    );
    const referer = request.headers.get('X-MT-Referer');
    if (referer) headers.set('Referer', referer);
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);
    const accept = request.headers.get('Accept');
    if (accept) headers.set('Accept', accept);
    const cookie = request.headers.get('X-MT-Cookie');
    if (cookie) headers.set('Cookie', cookie);

    const init = { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'follow' };

    let upstream;
    try {
      upstream = await fetch(target, init);
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: '上游请求失败：' + String(e && e.message || e) }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
      });
    }

    const out = new Headers(CORS);
    const keep = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag', 'Cache-Control'];
    keep.forEach((k) => {
      const v = upstream.headers.get(k);
      if (v) out.set(k, v);
    });
    if (!out.get('Accept-Ranges')) out.set('Accept-Ranges', 'bytes');

    return new Response(upstream.body, { status: upstream.status, headers: out });
  }
};