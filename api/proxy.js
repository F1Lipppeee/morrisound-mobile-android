const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CLIENT_ID_TTL = 24 * 60 * 60 * 1000;
const LINK_HOSTS = ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com'];
const MEDIA_HOSTS = /(^|\.)(sndcdn\.com|soundcloud\.cloud|soundcloud\.com)$/;
const API_PATHS = [
  /^\/search\/(tracks|users)$/,
  /^\/tracks\/?$/,
  /^\/tracks\/\d+$/,
  /^\/tracks\/\d+\/streams(?:\/[\w-]+){0,2}$/,
  /^\/users\/?$/,
  /^\/users\/\d+(\/tracks)?$/,
  /^\/playlists\/\d+(\/tracks)?$/,
  /^\/resolve$/,
  /^\/media\/soundcloud:tracks:\d+\/[\w-]+\/stream\/(hls|progressive)$/
];

let clientId = null;
let clientIdJob = null;

const timeout = () => AbortSignal.timeout(15000);
const fail = (status, proxyError) => Response.json({ proxyError }, { status });
const corsHeaders = () => ({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Cache-Control': 'no-store'
});

async function http(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, ...headers },
    signal: timeout()
  });
  if (!res.ok) {
    const error = new Error(`HTTP ${res.status} (${new URL(url).hostname})`);
    error.status = res.status;
    throw error;
  }
  return res;
}

async function scrapeClientId() {
  const html = await (await http('https://soundcloud.com/')).text();
  const hydrated = html.match(/"hydratable"\s*:\s*"apiClient"\s*,\s*"data"\s*:\s*\{\s*"id"\s*:\s*"([A-Za-z0-9]{32})"/);
  if (hydrated) return hydrated[1];

  const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/[a-z0-9-]+\.sndcdn\.com\/assets\/[^"]+\.js)"/g)]
    .map(match => match[1]).reverse();
  for (const src of scripts) {
    try {
      const js = await (await http(src)).text();
      const match = js.match(/\bclient_id["']?\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
      if (match) return match[1];
    } catch {}
  }
  throw new Error('Музыкальный сервис временно недоступен');
}

function getClientId(rejected) {
  if (clientId && clientId.id !== rejected && Date.now() - clientId.time < CLIENT_ID_TTL) return Promise.resolve(clientId.id);
  if (!clientIdJob) {
    clientIdJob = scrapeClientId()
      .then(id => {
        clientId = { id, time: Date.now() };
        return id;
      })
      .finally(() => { clientIdJob = null; });
  }
  return clientIdJob;
}

function isApiUrl(url) {
  return url.protocol === 'https:' && url.hostname === 'api-v2.soundcloud.com' && !url.port && !url.username && !url.password;
}

function isMediaUrl(url) {
  return url.protocol === 'https:' && MEDIA_HOSTS.test(url.hostname) && !url.port && !url.username && !url.password;
}

async function soundcloud(url) {
  let rejected;
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = await getClientId(rejected);
    const target = new URL(url.href);
    target.searchParams.set('client_id', id);
    const res = await fetch(target.href, {
      headers: {
        Accept: 'application/json',
        Origin: 'https://soundcloud.com',
        Referer: 'https://soundcloud.com/',
        'User-Agent': USER_AGENT
      },
      redirect: 'error',
      signal: timeout()
    });
    if (attempt === 0 && (res.status === 401 || res.status === 403)) {
      await res.body?.cancel();
      rejected = id;
      continue;
    }
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json; charset=utf-8' }
    });
  }
  return fail(502, 'Не удалось выполнить запрос');
}

function proxyEndpoint(request) {
  const endpoint = new URL(request.url);
  endpoint.search = '';
  endpoint.hash = '';
  return endpoint;
}

function mediaProxyUrl(target, endpoint) {
  const url = new URL(endpoint.href);
  url.searchParams.set('url', target.href);
  return url.href;
}

function rewriteHls(text, base, endpoint) {
  return text.split(/\r?\n/).map(line => {
    const value = line.trim();
    if (!value) return line;
    if (value.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_match, uri) => {
        const target = new URL(uri, base);
        if (!isMediaUrl(target)) throw new Error('Недопустимый адрес HLS-сегмента');
        return `URI="${mediaProxyUrl(target, endpoint)}"`;
      });
    }
    const target = new URL(value, base);
    if (!isMediaUrl(target)) throw new Error('Недопустимый адрес HLS-сегмента');
    return mediaProxyUrl(target, endpoint);
  }).join('\n');
}

async function media(request, url) {
  const range = request.headers.get('Range');
  const endpoint = proxyEndpoint(request);
  let target = url;
  for (let hop = 0; hop < 4; hop++) {
    const headers = {
      'User-Agent': USER_AGENT,
      Origin: 'https://soundcloud.com',
      Referer: 'https://soundcloud.com/'
    };
    if (range) headers.Range = range;
    const res = await fetch(target.href, { headers, redirect: 'manual', signal: timeout() });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('Location');
      const next = location ? new URL(location, target) : null;
      if (!next || !isMediaUrl(next)) return fail(502, 'Аудиопоток временно недоступен');
      await res.body?.cancel();
      target = next;
      continue;
    }

    const contentType = res.headers.get('Content-Type') || 'application/octet-stream';
    const hls = res.ok && (/mpegurl|m3u8/i.test(contentType) || /\.m3u8?$/i.test(target.pathname));
    if (hls) {
      if (Number(res.headers.get('Content-Length')) > 2 * 1024 * 1024) return fail(502, 'Аудиопоток временно недоступен');
      const playlist = rewriteHls(await res.text(), target, endpoint);
      return new Response(playlist, {
        status: res.status,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' }
      });
    }

    const outHeaders = { 'Content-Type': contentType };
    for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
      const value = res.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    return new Response(res.body, { status: res.status, headers: outHeaders });
  }
  return fail(502, 'Аудиопоток временно недоступен');
}

async function route(request) {
  if (request.method !== 'GET') return fail(405, 'Метод не поддерживается');
  const raw = new URL(request.url).searchParams.get('url');
  if (!raw || raw.length > 8192) return fail(400, 'Некорректный адрес');
  let url;
  try { url = new URL(raw); } catch { return fail(400, 'Некорректный адрес'); }
  url.hash = '';
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return fail(400, 'Некорректный адрес');

  if (url.hostname === 'lrclib.net' && url.pathname === '/api/search') {
    const res = await fetch(url.href, {
      headers: { 'User-Agent': 'MorriSound/1.0 (mobile music player)' },
      redirect: 'error',
      signal: timeout()
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json; charset=utf-8' }
    });
  }

  if (url.hostname === 'on.soundcloud.com') {
    const res = await fetch(url.href, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'manual',
      signal: timeout()
    });
    const location = res.headers.get('Location');
    const next = location ? new URL(location, url) : null;
    if (!next || next.protocol !== 'https:' || !LINK_HOSTS.includes(next.hostname) || next.port || next.username) {
      return fail(404, 'Короткая ссылка никуда не ведёт');
    }
    return Response.json({ location: next.href });
  }

  if (isApiUrl(url) && API_PATHS.some(pattern => pattern.test(url.pathname))) return soundcloud(url);
  if (isMediaUrl(url)) return media(request, url);
  return fail(403, 'Этот адрес не разрешён');
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    let response;
    try {
      response = await route(request);
    } catch (error) {
      console.error(error.message);
      response = fail(502, 'Внешний сервис недоступен');
    }
    const out = new Response(response.body, response);
    for (const [key, value] of Object.entries(corsHeaders())) out.headers.set(key, value);
    return out;
  }
};
