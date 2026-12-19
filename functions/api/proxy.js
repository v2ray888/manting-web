/**
 * 慢听 ManTing · 同源代理（Cloudflare Pages Functions）
 *
 * 路径：/api/proxy?url=<encodeURIComponent(目标地址)>
 * 作用：绕过浏览器跨域限制，透传 Range（音频拖动必需），补 CORS 头。
 * 与 worker/index.js 逻辑一致；Pages 部署时同源可用，不依赖 workers.dev 域名。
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
  'apple.com',
  'api.audius.co',
  'audius.co',
  'ccmixter.org',
  'radio-browser.info',
  'lrclib.net',
  'music.888706.xyz',
  'kxwa.top',
  'githubusercontent.com'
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

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
  });
}

export const onRequestOptions = async () => new Response(null, { status: 204, headers: CORS });

export const onRequest = async (context) => {
  const req = context.request;
  const target = new URL(req.url).searchParams.get('url');

  if (!target) return json({ ok: true, hint: '用法：/api/proxy?url=<目标地址>' });
  if (!allowed(target)) return json({ ok: false, error: '目标域名不在白名单内' }, 403);

  const headers = new Headers();
  headers.set(
    'User-Agent',
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36'
  );
  const referer = req.headers.get('X-MT-Referer');
  if (referer) headers.set('Referer', referer);
  const range = req.headers.get('Range');
  if (range) headers.set('Range', range);
  const accept = req.headers.get('Accept');
  if (accept) headers.set('Accept', accept);
  const cookie = req.headers.get('X-MT-Cookie');
  if (cookie) headers.set('Cookie', cookie);

  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow'
    });
  } catch (e) {
    return json({ ok: false, error: '上游请求失败：' + String((e && e.message) || e) }, 502);
  }

  const out = new Headers(CORS);
  ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag', 'Cache-Control'].forEach((k) => {
    const v = upstream.headers.get(k);
    if (v) out.set(k, v);
  });
  if (!out.get('Accept-Ranges')) out.set('Accept-Ranges', 'bytes');

  return new Response(upstream.body, { status: upstream.status, headers: out });
};