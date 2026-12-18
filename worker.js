// 콜다오 iOS 웹앱용 Cloudflare Worker (GitHub 연동 Workers Builds 로 배포)
//
//  1) GET  /?x=..&y=..&radius=..&prodcd=..  → 오피넷 aroundAll.do 중계 (x, y 는 KATEC 좌표)
//  2) POST /camera-report                   → 단속카메라 제보(사진 JPEG + 한 줄 메시지)를 ntfy 로 중계
//
//  - CORS 은 https://djddhap-star.github.io (GitHub Pages 콜다오 웹앱) 만 허용합니다.
//  - 비밀값은 이 공개 저장소에 쓰지 않고 Cloudflare 환경변수(Secret)로 받습니다.
//      OPINET_API_KEY : 오피넷 인증키 (aroundAll.do 의 certkey)
//      NTFY_TOPIC     : 제보를 쌓을 ntfy.envs.net 주제 이름 (없으면 500)
//    Cloudflare 대시보드 → Worker "ios" → Settings → Variables and Secrets 에서 추가하세요.

const ALLOWED_ORIGIN = 'https://djddhap-star.github.io';
const OPINET_ENDPOINT = 'https://www.opinet.co.kr/api/aroundAll.do';
const NTFY_BASE = 'https://ntfy.envs.net';
const MAX_PHOTO_BYTES = 8 * 1024 * 1024; // 8MB

function corsHeaders(request) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Report-Filename, X-Report-Message',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (request.headers.get('Origin') === ALLOWED_ORIGIN) {
    headers['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
  }
  return headers;
}

function jsonResponse(request, status, body) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: Object.assign(
      { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      corsHeaders(request)
    )
  });
}

// HTTP 헤더에는 ASCII 만 (안드로이드 NtfyClient.asciiHeader 와 같은 규칙)
function asciiHeader(text, maxLen) {
  let out = '';
  for (const ch of String(text == null ? '' : text)) {
    const code = ch.codePointAt(0);
    out += (code >= 32 && code <= 126) ? ch : '?';
  }
  return out.slice(0, maxLen || 300);
}

// ---------------------------------------------------------------------------
// 1) 오피넷 주유소 중계 — GET /?x=<KATEC x>&y=<KATEC y>&radius=<m>&prodcd=<B027|D047>
// ---------------------------------------------------------------------------
async function handleOil(request, env) {
  if (request.method !== 'GET') return jsonResponse(request, 405, { error: 'method not allowed' });

  const url = new URL(request.url);
  const x = Number(url.searchParams.get('x'));
  const y = Number(url.searchParams.get('y'));
  if (!isFinite(x) || !isFinite(y) || x <= 0 || y <= 0) {
    return jsonResponse(request, 400, { error: 'x, y (KATEC 좌표) 가 필요합니다' });
  }
  const radiusRaw = Number(url.searchParams.get('radius'));
  const radius = (isFinite(radiusRaw) && radiusRaw > 0) ? Math.min(Math.round(radiusRaw), 5000) : 3000;
  const prodcdRaw = String(url.searchParams.get('prodcd') || 'B027').toUpperCase();
  const prodcd = /^[A-Z0-9]{4}$/.test(prodcdRaw) ? prodcdRaw : 'B027';

  const key = env.OPINET_API_KEY;
  if (!key) return jsonResponse(request, 500, { error: 'OPINET_API_KEY 환경변수가 설정되지 않았습니다' });

  const upstream = new URL(OPINET_ENDPOINT);
  upstream.searchParams.set('certkey', key);
  upstream.searchParams.set('x', x.toFixed(1));
  upstream.searchParams.set('y', y.toFixed(1));
  upstream.searchParams.set('radius', String(radius));
  upstream.searchParams.set('sort', '2');
  upstream.searchParams.set('prodcd', prodcd);
  upstream.searchParams.set('out', 'json');

  try {
    const res = await fetch(upstream.toString(), { headers: { 'Accept': 'application/json' } });
    const text = await res.text();
    if (!res.ok) return jsonResponse(request, 502, { error: 'opinet HTTP ' + res.status });
    let data;
    try {
      data = JSON.parse(text.trim());
    } catch (e) {
      return jsonResponse(request, 502, { error: 'opinet 응답을 JSON 으로 읽지 못했습니다' });
    }
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: Object.assign(
        { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        corsHeaders(request)
      )
    });
  } catch (e) {
    return jsonResponse(request, 502, { error: 'opinet 연결 실패: ' + (e && e.message ? e.message : String(e)) });
  }
}

// ---------------------------------------------------------------------------
// 2) 단속카메라 제보 중계 — POST /camera-report
//    헤더 X-Report-Filename: yyyyMMdd-HHmmss.jpg
//    헤더 X-Report-Message : coldao report yyyy-MM-dd HH:mm:ss <위도 6자리>/<경도 6자리> bearing=<0~359|?>
//    본문: JPEG 사진 원문 → ntfy 에 안드로이드 콜다오와 같은 헤더로 PUT
// ---------------------------------------------------------------------------
async function handleCameraReport(request, env) {
  if (request.method !== 'POST') return jsonResponse(request, 405, { error: 'method not allowed' });

  const topic = String(env.NTFY_TOPIC || '').trim();
  if (!topic) return jsonResponse(request, 500, { error: 'NTFY_TOPIC 환경변수가 설정되지 않았습니다' });

  const filename = String(request.headers.get('X-Report-Filename') || '').trim();
  if (!/^\d{8}-\d{6}\.jpg$/.test(filename)) {
    return jsonResponse(request, 400, { error: 'X-Report-Filename 형식이 잘못되었습니다 (yyyyMMdd-HHmmss.jpg)' });
  }
  const rawMessage = String(request.headers.get('X-Report-Message') || '').trim();
  if (!rawMessage) {
    return jsonResponse(request, 400, { error: 'X-Report-Message 헤더가 필요합니다' });
  }
  const message = asciiHeader(rawMessage, 300);

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (isFinite(declared) && declared > MAX_PHOTO_BYTES) {
    return jsonResponse(request, 413, { error: '사진이 너무 큽니다 (최대 8MB)' });
  }

  let bytes;
  try {
    bytes = new Uint8Array(await request.arrayBuffer());
  } catch (e) {
    return jsonResponse(request, 400, { error: '사진 본문을 읽지 못했습니다' });
  }
  if (bytes.length > MAX_PHOTO_BYTES) return jsonResponse(request, 413, { error: '사진이 너무 큽니다 (최대 8MB)' });
  // JPEG 매직 바이트(FF D8) — 사진 필수 규칙
  if (bytes.length < 3 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
    return jsonResponse(request, 400, { error: 'JPEG 사진이 필요합니다' });
  }

  try {
    const res = await fetch(NTFY_BASE + '/' + encodeURIComponent(topic), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Filename': filename,
        'Title': 'Coldao report',
        'Message': message
      },
      body: bytes
    });
    if (!res.ok) {
      return jsonResponse(request, 502, { ok: false, status: res.status, error: 'ntfy HTTP ' + res.status });
    }
    return jsonResponse(request, 200, { ok: true, status: res.status });
  } catch (e) {
    return jsonResponse(request, 502, { ok: false, error: 'ntfy 연결 실패: ' + (e && e.message ? e.message : String(e)) });
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    const url = new URL(request.url);
    if (url.pathname === '/camera-report') return handleCameraReport(request, env);
    if (url.pathname === '/' || url.pathname === '') return handleOil(request, env);
    if (url.pathname === '/health') return jsonResponse(request, 200, { ok: true, worker: 'ios' });
    return jsonResponse(request, 404, { error: 'not found' });
  }
};
