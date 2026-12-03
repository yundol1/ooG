/* ==========================================================================
 * ooG v40.5 — PDF 미리보기 (경량 · 외부 라이브러리 없음) · 여러 쪽 지원
 * --------------------------------------------------------------------------
 *  채팅에 붙은 PDF 파일 카드 위에 **쪽 그림**을 그리고, 여러 쪽이면 넘겨 본다.
 *
 *  왜 직접 그리나
 *   · 단일 파일 번들(`ooG_v40_5.html`)은 **바깥 참조 0건**이어야 한다(file:// 에서도 열린다).
 *     그래서 CDN 의 PDF 뷰어 라이브러리를 불러오지 않는다.
 *   · 브라우저가 PDF 를 보여 주는 창(내장 뷰어)은 그림으로 떠 올릴 수 없다(플러그인).
 *
 *  무엇을 그리나 (PDF 안에서 흔히 쓰는 만큼만)
 *   · 쪽 트리(/Catalog → /Pages → /Kids)를 순서대로 걸어 **전체 쪽 수**를 센다
 *   · 페이지 상자(MediaBox)와 내용 스트림(FlateDecode·ASCIIHexDecode·ASCII85Decode) 읽기
 *   · 선·네모·곡선(f/s/S/B) · 색(rg/RG/g/G/k/K) · 선 굵기(w) · 변환(q/Q/cm)
 *   · 글자(BT/ET · Tf · Td/TD/Tm/T* · Tj/TJ/'/\") — 글꼴 파일을 뜯지 않고 기본 글꼴로 그린다
 *   · 그림(XObject /Image · DCTDecode(JPEG) · FlateDecode 8bit RGB/Gray/CMYK)
 *   · **Form XObject**(/Subtype /Form)를 **재귀**로 펼친다 — /Matrix 변환·자체 /Resources·
 *     안에 든 그림 XObject·또 다른 Form 까지(깊이 8까지). 스캔 PDF(한 장 그림을 Form 으로 감싼 것)와
 *     겹친 도형 PDF 가 첫 쪽/각 쪽에 그려진다.
 *   · 그 밖의 암호화·특수 필터·이상한 구조는 **조용히 null** — 화면은 PDF 배지로 남는다.
 *
 *  쓰는 법
 *     OOGPdf.previewFirstPage(bytes, pageIndex?) -> Promise<{ dataUrl, width, height, pageIndex, pageCount } | null>
 *     OOGPdf.previewUrl(url, pageIndex?)         -> Promise<같은 결과 | null>  (주소+쪽별 캐시 · 원본은 한 번만 받는다)
 * ========================================================================== */
(function () {
  'use strict';

  const PAGE_W = 620;                 /* 그리는 그림의 가로(px) — 카드에서 2배쯤 선명 */
  const MAX_FORM_DEPTH = 8;           /* Form XObject 재귀 깊이 상한 */
  const docCache = new Map();         /* 주소 → Promise<문서(파싱 결과) | null> */
  const pageCache = new Map();        /* `주소|쪽` → Promise<그림 | null> */
  const bytesCache = new Map();       /* 바이트 → 문서(검사용 previewFirstPage 캐시) */

  function latin1(bytes) {
    let out = '';
    const CH = 8192;
    for (let i = 0; i < bytes.length; i += CH) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return out;
  }

  /* ---------------- 스트림 풀기 ---------------- */
  async function inflate(bytes) {
    if (typeof DecompressionStream === 'undefined') return null;
    for (const fmt of ['deflate', 'deflate-raw']) {
      try {
        const ds = new DecompressionStream(fmt);
        const stream = new Blob([bytes]).stream().pipeThrough(ds);
        const buf = await new Response(stream).arrayBuffer();
        return new Uint8Array(buf);
      } catch (e) { /* 다음 형식으로 */ }
    }
    return null;
  }

  function unhex(bytes) {
    const s = latin1(bytes).replace(/[^0-9A-Fa-f]/g, '');
    const out = new Uint8Array(Math.floor(s.length / 2));
    for (let i = 0; i < out.length; i += 1) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }

  function ascii85(bytes) {
    const s = latin1(bytes).replace(/\s+/g, '').replace(/^<~/, '').replace(/~>$/, '');
    const out = [];
    let group = [];
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === 'z' && group.length === 0) { out.push(0, 0, 0, 0); continue; }
      group.push(ch.charCodeAt(0) - 33);
      if (group.length === 5) {
        let v = 0;
        group.forEach((g) => { v = v * 85 + g; });
        out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
        group = [];
      }
    }
    if (group.length) {
      const n = group.length;
      while (group.length < 5) group.push(84);
      let v = 0;
      group.forEach((g) => { v = v * 85 + g; });
      const four = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
      out.push(...four.slice(0, n - 1));
    }
    return new Uint8Array(out);
  }

  /* ---------------- PDF 구조 ---------------- */
  function parseObjects(bytes) {
    const text = latin1(bytes);
    const objs = new Map();
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(text))) {
      const num = Number(m[1]);
      const start = m.index + m[0].length;
      let endIdx = text.indexOf('endobj', start);
      if (endIdx < 0) endIdx = text.length;
      const body = text.slice(start, endIdx);
      const si = body.indexOf('stream');
      let dict = body;
      let stream = null;
      if (si >= 0) {
        dict = body.slice(0, si);
        let s0 = start + si + 6;
        if (text[s0] === '\r') s0 += 1;
        if (text[s0] === '\n') s0 += 1;
        let ei = body.lastIndexOf('endstream');
        if (ei < 0) ei = body.length;
        /* /Length 가 숫자면 그만큼만 — 끝에 붙은 개행이 압축 해제를 방해하지 않게. */
        const lenM = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
        let e0 = start + ei;
        if (lenM) {
          const want = Number(lenM[1]);
          const hard = s0 + want;
          if (want > 0 && hard <= start + ei) e0 = hard;
        } else {
          /* 길이를 모르면 endstream 앞의 개행을 뺀다(압축 스트림은 뒤에 여분 바이트를 싫어한다). */
          while (e0 > s0 && (text[e0 - 1] === '\n' || text[e0 - 1] === '\r')) e0 -= 1;
        }
        stream = bytes.subarray(s0, e0);
      }
      objs.set(num, { num, dict, stream });
    }
    return { text, objs };
  }

  /** `<<` 에서 시작하는 사전 하나를 겹침(<< >>)을 세어 끝까지 읽는다. */
  function dictAfter(text, at) {
    const start = text.indexOf('<<', at);
    if (start < 0) return '';
    let depth = 0;
    let i = start;
    while (i < text.length - 1) {
      if (text[i] === '<' && text[i + 1] === '<') { depth += 1; i += 2; continue; }
      if (text[i] === '>' && text[i + 1] === '>') {
        depth -= 1; i += 2;
        if (depth === 0) return text.slice(start, i);
        continue;
      }
      i += 1;
    }
    return text.slice(start);
  }

  function refOf(dict, key) {
    const m = new RegExp(`/${key}\\s+(\\d+)\\s+0\\s+R`).exec(dict || '');
    return m ? Number(m[1]) : null;
  }

  async function streamBytes(obj) {
    if (!obj || !obj.stream) return null;
    let data = obj.stream;
    const f = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(obj.dict);
    const filters = f ? (f[1].match(/\/(\w+)/g) || []).map((x) => x.slice(1)) : [];
    for (const name of filters) {
      if (name === 'FlateDecode' || name === 'Fl') {
        const out = await inflate(data);
        if (!out) return null;
        data = out;
      } else if (name === 'ASCIIHexDecode' || name === 'AHx') {
        data = unhex(data);
      } else if (name === 'ASCII85Decode' || name === 'A85') {
        data = ascii85(data);
      } else if (name === 'DCTDecode' || name === 'DCT') {
        /* JPEG 그대로 — 그림 그리는 쪽(drawImage)이 Image 로 읽는다. */
        if (filters.length === 1) return data;
      } else {
        return null;                     /* LZW·RunLength·Crypt 등은 그리지 않는다 */
      }
    }
    return data;
  }

  /**
   * 객체 스트림(/Type /ObjStm) 펼치기 — 요즘 PDF(크롬 인쇄·최신 워드)는 쪽·자원 사전을
   * 압축 한 덩어리 안에 넣는다. 펼치지 않으면 쪽을 찾지 못해 미리보기가 비어 버린다.
   *  구성: `/N 개수 /First 머리길이` + (객체번호 오프셋)×N + 객체 본문들(오프셋은 First 기준).
   */
  async function expandObjectStreams(objs) {
    const stems = [...objs.values()].filter((o) => /\/Type\s*\/ObjStm/.test(o.dict || ''));
    for (const st of stems) {
      const data = await streamBytes(st);
      if (!data) continue;
      const text = latin1(data);
      const n = Number((/\/N\s+(\d+)/.exec(st.dict) || [])[1] || 0);
      const first = Number((/\/First\s+(\d+)/.exec(st.dict) || [])[1] || 0);
      if (!n || !first) continue;
      const head = text.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i < n; i += 1) {
        const num = head[i * 2];
        const off = head[i * 2 + 1];
        if (!Number.isFinite(num) || !Number.isFinite(off) || objs.has(num)) continue;
        const start = first + off;
        const next = i + 1 < n ? first + head[(i + 1) * 2 + 1] : text.length;
        objs.set(num, { num, dict: text.slice(start, next), stream: null });
      }
    }
  }

  /** /Rotate — 쪽에 없으면 부모(/Pages)에서 물려받는다. */
  function rotateOf(dict, objs) {
    let d = dict;
    for (let depth = 0; depth < 4; depth += 1) {
      const m = /\/Rotate\s+(-?\d+)/.exec(d || '');
      if (m) return ((Number(m[1]) % 360) + 360) % 360;
      const parent = refOf(d, 'Parent');
      if (!parent || !objs.has(parent)) break;
      d = objs.get(parent).dict;
    }
    return 0;
  }

  function isPage(dict) {
    return /\/Type\s*\/Page(?![s\w])/.test(dict || '');
  }

  /**
   * 쪽을 **문서 순서**대로 모은다 — /Catalog → /Pages → /Kids 트리를 걸어 내려간다.
   *  종전에는 객체 번호 순으로 첫 쪽을 골라, 쪽 객체가 뒤섞인 PDF(크롬 인쇄·ObjStm)에서
   *  순서가 틀릴 수 있었다. 트리를 못 찾으면 객체 번호 순으로 물러난다.
   */
  function collectPages(objs) {
    const out = [];
    const seen = new Set();
    const walk = (ref, depth) => {
      if (depth > 12 || !Number.isFinite(ref) || seen.has(ref) || !objs.has(ref)) return;
      seen.add(ref);
      const d = objs.get(ref).dict || '';
      if (isPage(d)) { out.push(objs.get(ref)); return; }
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(d);
      if (kids) {
        const refs = (kids[1].match(/(\d+)\s+0\s+R/g) || []).map((s) => Number(s.split(/\s+/)[0]));
        refs.forEach((r) => walk(r, depth + 1));
      }
    };
    const cat = [...objs.values()].find((o) => /\/Type\s*\/Catalog/.test(o.dict || ''));
    const root = cat ? refOf(cat.dict, 'Pages') : null;
    if (root) walk(root, 0);
    if (out.length) return out;
    return [...objs.values()].filter((o) => isPage(o.dict)).sort((a, b) => a.num - b.num);
  }

  function mediaBoxOf(dict, objs) {
    let d = dict;
    for (let depth = 0; depth < 4; depth += 1) {
      const m = /\/MediaBox\s*\[\s*([-\d.\s]+)\]/.exec(d || '');
      if (m) {
        const n = m[1].trim().split(/\s+/).map(Number);
        if (n.length === 4 && n.every((v) => Number.isFinite(v))) return n;
      }
      const parent = refOf(d, 'Parent');
      if (!parent || !objs.has(parent)) break;
      d = objs.get(parent).dict;
    }
    return [0, 0, 595, 842];             /* A4 기본 */
  }

  /** /Resources — 쪽에 없으면 부모(/Pages)에서 물려받는다. */
  function resourcesDictOf(dict, objs) {
    let d = dict;
    for (let depth = 0; depth < 4; depth += 1) {
      const ref = refOf(d, 'Resources');
      if (ref && objs.has(ref)) return objs.get(ref).dict;
      const inline = /\/Resources\s*<<[\s\S]*>>/.exec(d || '');
      if (inline) return dictAfter(d, inline.index + inline[0].indexOf('<<'));
      const parent = refOf(d, 'Parent');
      if (!parent || !objs.has(parent)) break;
      d = objs.get(parent).dict;
    }
    return '';
  }

  /** XObject 이름 → 객체 번호 (그 사전의 /XObject). */
  function xobjectMapOf(resDict) {
    const map = new Map();
    const xo = /\/XObject\s*(?:(\d+)\s+0\s+R|<<)/.exec(resDict || '');
    if (!xo) return map;
    let block = '';
    if (xo[0].endsWith('<<')) block = dictAfter(resDict, xo.index + xo[0].length - 2);
    else if (xo[1]) block = xo[1];       /* 참조면 번호만 — 부르는 쪽이 사전을 푼다 */
    /* 이름에는 점이 들어간다(FormXob.a79…) — 글자·숫자·._+- 를 받는다. */
    const re = /\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g;
    let m;
    while ((m = re.exec(block))) map.set(m[1], Number(m[2]));
    return map;
  }

  /* ---------------- 내용 스트림 해석 ---------------- */
  const NUM = /^[-+]?(?:\d+\.?\d*|\.\d+)$/;
  const TOKEN = /\s*(\/[^\s\/\[\]<>(){}]+|<<|>>|\[|\]|\((?:\\\\.|[^\\\\()])*\)|<[0-9A-Fa-f\s]*>|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"*][A-Za-z0-9'"*]*)/g;

  function tokenize(src) {
    const out = [];
    let m;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(src))) {
      const v = m[1];
      if (v === '[' || v === ']' || v === '<<' || v === '>>') out.push({ t: 'punct', v });
      else if (v[0] === '/') out.push({ t: 'name', v: v.slice(1) });
      else if (v[0] === '(') out.push({ t: 'str', v: pdfString(v.slice(1, -1)) });
      else if (v[0] === '<') out.push({ t: 'str', v: hexString(v.slice(1, -1)) });
      else if (NUM.test(v)) out.push({ t: 'num', v: Number(v) });
      else out.push({ t: 'op', v });
    }
    return out;
  }

  function pdfString(raw) {
    return raw.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (all, e) => {
      if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
      return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[e] || e;
    });
  }

  function hexString(raw) {
    const s = raw.replace(/[^0-9A-Fa-f]/g, '');
    let out = '';
    for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode(parseInt(s.substr(i, 2), 16));
    return out;
  }

  /* 행렬: [a b c d e f] */
  /** 행렬 곱 M·N — 점은 N 을 먼저, 그다음 M 을 지난다(표준 열벡터 규칙). */
  function mul(m, n) {
    return [
      m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]
    ];
  }
  function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }

  const IDENT = [1, 0, 0, 1, 0, 0];

  /** `/Matrix [a b c d e f]` — 없으면 단위 행렬. */
  function matrixOf(dict) {
    const m = /\/Matrix\s*\[\s*([-\d.\s]+)\]/.exec(dict || '');
    if (!m) return IDENT.slice();
    const n = m[1].trim().split(/\s+/).map(Number);
    return n.length === 6 && n.every((v) => Number.isFinite(v)) ? n : IDENT.slice();
  }

  function blobToImage(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  /* ---------------- 그리기 ---------------- */
  async function renderPage(doc, pageIndex) {
    const objs = doc.objs;
    const pages = doc.pages;
    const index = Math.max(0, Math.min(pages.length - 1, Number(pageIndex) || 0));
    const page = pages[index];
    if (!page) return null;
    const mb = mediaBoxOf(page.dict, objs);
    const pw = Math.abs(mb[2] - mb[0]) || 595;
    const ph = Math.abs(mb[3] - mb[1]) || 842;
    /* /Rotate 는 **일부러 따르지 않는다**: 돌린 쪽을 우리가 다시 돌리면 글자·그림 자리가
       PDF 마다 달라져 오히려 읽기 어려운 그림이 나왔다(12/3 실측). 회전 값은 무시하고
       저장된 좌표 그대로 그린다 — 쪽이 옆으로 누워 보여도 내용은 빠짐없이 보인다. */
    const scale = PAGE_W / pw;
    const H = Math.max(80, Math.round(ph * scale));

    const canvas = document.createElement('canvas');
    canvas.width = PAGE_W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, PAGE_W, H);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.textBaseline = 'alphabetic';

    /* PDF 사용자 공간 → 캔버스(위아래 뒤집기) */
    const base = [scale, 0, 0, -scale, -mb[0] * scale, (mb[1] + ph) * scale];

    /* 내용 스트림 모으기 */
    let contentsRefs = [];
    const cm = /\/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)/.exec(page.dict);
    if (cm) {
      contentsRefs = (cm[1].match(/\d+\s+0\s+R/g) || []).map((s) => Number(s.split(/\s+/)[0]));
    }
    let source = '';
    for (const r of contentsRefs) {
      const data = await streamBytes(objs.get(r));
      if (data) source += latin1(data) + '\n';
    }

    const state = {
      ctm: base, stack: [], fill: '#000000', stroke: '#000000', lineWidth: 1,
      font: 'sans-serif', fontSize: 12, leading: 14, tm: IDENT, tlm: IDENT,
      path: [], hasPath: false, textLeadingSet: false
    };
    const toDev = (x, y) => apply(state.ctm, x, y);

    function newPath() { state.path = []; state.hasPath = false; }
    function moveTo(x, y) { const p = toDev(x, y); state.path.push(['m', p[0], p[1]]); state.startPt = p; state.hasPath = true; }
    function lineTo(x, y) { const p = toDev(x, y); state.path.push(['l', p[0], p[1]]); state.hasPath = true; }
    function curveTo(x1, y1, x2, y2, x3, y3) {
      const a = toDev(x1, y1); const b = toDev(x2, y2); const c = toDev(x3, y3);
      state.path.push(['c', a[0], a[1], b[0], b[1], c[0], c[1]]); state.hasPath = true;
    }
    function rect(x, y, w, h) {
      const a = toDev(x, y); const b = toDev(x + w, y + h);
      state.path.push(['r', Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])]);
      state.hasPath = true;
    }
    function tracePath() {
      ctx.beginPath();
      state.path.forEach((p) => {
        if (p[0] === 'm') ctx.moveTo(p[1], p[2]);
        else if (p[0] === 'l') ctx.lineTo(p[1], p[2]);
        else if (p[0] === 'c') ctx.bezierCurveTo(p[1], p[2], p[3], p[4], p[5], p[6]);
        else if (p[0] === 'r') ctx.rect(p[1], p[2], p[3], p[4]);
      });
    }
    function paint(fill, stroke) {
      if (!state.hasPath) return;
      tracePath();
      if (fill) { ctx.fillStyle = state.fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = state.stroke; ctx.lineWidth = Math.max(0.4, state.lineWidth * scale); ctx.stroke(); }
      newPath();
    }

    function shown(text) {
      if (!text) return;
      const [a, b, c, d, e, f] = mul(state.ctm, state.tm);
      const size = Math.abs(state.fontSize) * Math.hypot(a, b) || 10;
      if (size < 1.2) return;
      /* 글자 폭을 글꼴에서 재서 다음 글자 자리로 — TJ 자간·다음 줄 위치가 대략 맞는다. */
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.translate(e, f);
      /* 쪽이 돌아 있으면(/Rotate) 글자도 그 각도로 — atan2(b,a) 는 위아래 뒤집기(0/180)에 영향받지 않는다. */
      const ang = Math.atan2(b, a);
      if (ang) ctx.rotate(ang);
      ctx.fillStyle = state.fill;
      ctx.font = `${Math.max(4, Math.min(size, 220))}px ${state.font}`;
      ctx.fillText(text, 0, 0);
      const w = ctx.measureText(text).width;
      ctx.restore();
      state.tm = mul(state.tm, [1, 0, 0, 1, w / Math.max(0.0001, Math.hypot(a, b)), 0]);
    }

    function nextLine(tx, ty) {
      state.tlm = mul(state.tlm, [1, 0, 0, 1, tx, ty]);
      state.tm = state.tlm.slice();
    }

    const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    const colorFrom = (ops) => {
      if (ops.length === 4) {
        const [c, m, y, k] = ops;
        const r = 255 * (1 - c) * (1 - k);
        const g = 255 * (1 - m) * (1 - k);
        const b = 255 * (1 - y) * (1 - k);
        return `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
      }
      if (ops.length === 3) {
        const [r, g, b] = ops;
        return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
      }
      const g = ops[0];
      return `rgb(${Math.round((g || 0) * 255)},${Math.round((g || 0) * 255)},${Math.round((g || 0) * 255)})`;
    };

    /**
     * 내용 스트림 하나를 실행한다. Form XObject 는 이 함수를 자기 사전·변환으로 **다시** 부른다.
     *  · resDict — 이 스트림의 /Resources (Form 은 자기 것, 없으면 물려받은 것)
     *  · depth  — Form 재귀 깊이(무한 루프 방지)
     */
    async function runContent(src, resDict, depth) {
      if (!src || !String(src).trim()) return;
      const xobjects = xobjectMapOf(resDict);
      /* /XObject 가 참조(<< 대신 N 0 R)면 그 사전에서 이름표를 푼다. */
      if (!xobjects.size) {
        const xref = refOf(resDict, 'XObject');
        if (xref && objs.has(xref)) xobjectMapOf(objs.get(xref).dict).forEach((v, k) => xobjects.set(k, v));
      }
      const tokens = tokenize(src);
      let ops = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const tk = tokens[i];
        if (tk.t !== 'op') { ops.push(tk); continue; }
        const name = tk.v;
        const nums = ops.filter((o) => o.t === 'num').map((o) => o.v);
        switch (name) {
          case 'q': state.stack.push({ ctm: state.ctm.slice(), fill: state.fill, stroke: state.stroke, lineWidth: state.lineWidth, font: state.font, fontSize: state.fontSize }); break;
          case 'Q': { const s = state.stack.pop(); if (s) Object.assign(state, s); break; }
          case 'cm': if (nums.length >= 6) state.ctm = mul(state.ctm, nums.slice(-6)); break;
          case 'w': state.lineWidth = num(nums[0], 1); break;
          case 'g': case 'rg': case 'k': case 'sc': case 'scn': state.fill = colorFrom(nums); break;
          case 'G': case 'RG': case 'K': case 'SC': case 'SCN': state.stroke = colorFrom(nums); break;
          case 're': if (nums.length >= 4) rect(nums[0], nums[1], nums[2], nums[3]); break;
          case 'm': if (nums.length >= 2) moveTo(nums[0], nums[1]); break;
          case 'l': if (nums.length >= 2) lineTo(nums[0], nums[1]); break;
          case 'c': if (nums.length >= 6) curveTo(nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]); break;
          case 'v': case 'y': if (nums.length >= 4) lineTo(nums[0], nums[1]); break;
          case 'h': if (state.startPt) { state.path.push(['l', state.startPt[0], state.startPt[1]]); } break;
          case 'f': case 'F': case 'f*': paint(true, false); break;
          case 'S': case 's': paint(false, true); break;
          case 'B': case 'B*': case 'b': paint(true, true); break;
          case 'n': newPath(); break;
          case 'BT': state.tm = IDENT.slice(); state.tlm = IDENT.slice(); break;
          case 'ET': break;
          case 'Tf': {
            const sizeIdx = nums.length ? nums[nums.length - 1] : 12;
            state.fontSize = sizeIdx;
            state.font = 'sans-serif';
            break;
          }
          case 'TL': state.leading = num(nums[0], state.fontSize * 1.2); break;
          case 'Td': nextLine(num(nums[0], 0), num(nums[1], 0)); break;
          case 'TD': { const ty = num(nums[1], 0); state.leading = -ty; nextLine(num(nums[0], 0), ty); break; }
          case 'Tm': if (nums.length >= 6) { state.tlm = nums.slice(-6); state.tm = state.tlm.slice(); } break;
          case 'T*': nextLine(0, -state.leading); break;
          case 'Tj': case "'": case '"': {
            if (name !== 'Tj') nextLine(0, -state.leading);
            const strs = ops.filter((o) => o.t === 'str');
            if (strs.length) shown(strs[strs.length - 1].v);
            break;
          }
          case 'TJ': {
            /* [ (글자) -120 (글자) ] — 숫자는 자간(1/1000 em) */
            let pending = '';
            const flush = () => { if (pending) { shown(pending); pending = ''; } };
            ops.forEach((o) => {
              if (o.t === 'str') pending += o.v;
              else if (o.t === 'num') {
                flush();
                const adv = (-o.v / 1000) * state.fontSize;
                state.tm = mul(state.tm, [1, 0, 0, 1, adv, 0]);
              }
            });
            flush();
            break;
          }
          case 'Do': {
            const who = ops.filter((o) => o.t === 'name').pop();
            if (who) await drawXObject(who.v, xobjects, resDict, depth);
            break;
          }
          default: break;
        }
        ops = [];
      }
    }

    /** XObject 하나 — Form 이면 재귀로 펼치고, 그림이면 캔버스에 놓는다. */
    async function drawXObject(name, xmap, parentRes, depth) {
      const ref = xmap.get(name);
      if (!ref || !objs.has(ref)) return;
      const obj = objs.get(ref);
      if (/\/Subtype\s*\/Form/.test(obj.dict)) {
        if (depth >= MAX_FORM_DEPTH) return;
        const inner = await streamBytes(obj);
        if (!inner) return;
        const innerRes = resourcesDictOf(obj.dict, objs) || parentRes || '';
        const savedCtm = state.ctm.slice();
        const savedStack = state.stack.length;
        /* Form 은 자기 /Matrix 로 놓이고, 자체 /BBox 는 그리기 범위만 알려 준다(많은 PDF 가 생략). */
        state.ctm = mul(state.ctm, matrixOf(obj.dict));
        try {
          await runContent(latin1(inner), innerRes, depth + 1);
        } finally {
          state.stack.length = savedStack;   /* 열린 q 를 Form 밖으로 흘리지 않는다 */
          state.ctm = savedCtm;
        }
        return;
      }
      if (!/\/Subtype\s*\/Image/.test(obj.dict)) return;
      const data = await streamBytes(obj);
      if (!data || !data.length) return;
      const w = Number((/\/Width\s+(\d+)/.exec(obj.dict) || [])[1]);
      const h = Number((/\/Height\s+(\d+)/.exec(obj.dict) || [])[1]);
      if (!w || !h) return;
      let img = null;
      const isJpeg = /\/DCTDecode/.test(obj.dict);
      try {
        if (isJpeg) {
          const blob = new Blob([data], { type: 'image/jpeg' });
          img = await blobToImage(blob);
        } else {
          /* FlateDecode 8bit — DeviceRGB(3) · DeviceGray(1) · DeviceCMYK(4, 근사) */
          const bpc = Number((/\/BitsPerComponent\s+(\d+)/.exec(obj.dict) || [])[1] || 8);
          if (bpc !== 8) return;
          let comps = 3;
          if (/\/DeviceGray|\/CalGray/.test(obj.dict)) comps = 1;
          else if (/\/DeviceCMYK/.test(obj.dict)) comps = 4;
          if (!/\/ColorSpace/.test(obj.dict)) comps = 3;
          const need = w * h * comps;
          if (data.length < need) return;
          const canvas2 = document.createElement('canvas');
          canvas2.width = w; canvas2.height = h;
          const c2 = canvas2.getContext('2d');
          const im = c2.createImageData(w, h);
          for (let i = 0, p = 0; i < w * h; i += 1, p += comps) {
            const d = im.data;
            if (comps === 1) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = data[p]; }
            else if (comps === 3) { d[i * 4] = data[p]; d[i * 4 + 1] = data[p + 1]; d[i * 4 + 2] = data[p + 2]; }
            else {
              const k = data[p + 3] / 255;
              d[i * 4] = 255 * (1 - data[p] / 255) * (1 - k);
              d[i * 4 + 1] = 255 * (1 - data[p + 1] / 255) * (1 - k);
              d[i * 4 + 2] = 255 * (1 - data[p + 2] / 255) * (1 - k);
            }
            d[i * 4 + 3] = 255;
          }
          c2.putImageData(im, 0, 0);
          img = canvas2;
        }
      } catch (e) { img = null; }
      if (!img) return;
      /* 그림은 단위 정사각형(0..1)에 놓인다 — 지금 변환으로 그린다. */
      ctx.save();
      ctx.setTransform(state.ctm[0], state.ctm[1], state.ctm[2], state.ctm[3], state.ctm[4], state.ctm[5]);
      try { ctx.drawImage(img, 0, 0, 1, 1); } catch (e) { /* 그리지 못하면 넘어간다 */ }
      ctx.restore();
    }

    const empty = !source.trim();
    if (!empty) await runContent(source, resourcesDictOf(page.dict, objs), 0);
    return { canvas, width: PAGE_W, height: H, empty, pageIndex: index };
  }

  /* ---------------- 문서 파싱(주소별 한 번) ---------------- */
  async function parseDocument(src) {
    const bytes = src instanceof Uint8Array ? src : new Uint8Array(src);
    if (bytes.length < 32) return null;
    if (latin1(bytes.subarray(0, 5)) !== '%PDF-') return null;
    /* 암호화된 PDF 는 그리지 않는다(깔끔한 배지 폴백). */
    if (/\/Encrypt\s/.test(latin1(bytes.subarray(0, Math.min(bytes.length, 4096))))) return null;
    const parsed = parseObjects(bytes);
    await expandObjectStreams(parsed.objs);
    const pages = collectPages(parsed.objs);
    if (!pages.length) return null;
    return { bytes, objs: parsed.objs, pages, pageCount: pages.length };
  }

  async function renderDocument(doc, pageIndex) {
    if (!doc) return null;
    const out = await renderPage(doc, pageIndex);
    if (!out || !out.canvas) return null;
    return {
      dataUrl: out.canvas.toDataURL('image/png'),
      width: out.width,
      height: out.height,
      empty: !!out.empty,
      pageIndex: out.pageIndex,
      pageCount: doc.pageCount
    };
  }

  /**
   * 메모리에 있는 PDF 바이트의 한 쪽을 그린다.
   *  · pageIndex 를 주지 않으면 첫 쪽(0). 같은 바이트는 파싱 결과를 다시 쓴다.
   */
  async function previewFirstPage(bytes, pageIndex) {
    try {
      const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      /* 같은 바이트인지 빠르게 알아보는 열쇠 — 길이 + 군데군데 64바이트 표본. */
      let h = 2166136261;
      const step = Math.max(1, Math.floor(src.length / 64));
      for (let i = 0; i < src.length; i += step) h = ((h ^ src[i]) * 16777619) >>> 0;
      const key = `${src.length}:${h}`;
      let doc = bytesCache.get(key);
      if (!doc) {
        doc = await parseDocument(src);
        if (doc) bytesCache.set(key, doc);
      }
      if (!doc) return null;
      return await renderDocument(doc, pageIndex);
    } catch (e) {
      return null;
    }
  }

  /**
   * 주소의 PDF 한 쪽을 그린다.
   *  · 주소는 한 번만 받고(문서 캐시), 쪽 그림은 `주소|쪽` 으로 따로 캐시한다.
   *  · N 쪽 PDF 의 2쪽을 처음 열 때 다시 내려받지 않는다.
   */
  async function previewUrl(url, pageIndex) {
    const key = String(url || '');
    const at = Math.max(0, Number(pageIndex) || 0);
    if (!key) return null;
    const pageKey = `${key}|${at}`;
    if (pageCache.has(pageKey)) return pageCache.get(pageKey);
    const job = (async () => {
      try {
        let doc = docCache.get(key);
        if (!doc) {
          doc = (async () => {
            const res = await fetch(key, { mode: 'cors', credentials: 'omit' });
            if (!res.ok) return null;
            return await parseDocument(new Uint8Array(await res.arrayBuffer()));
          })();
          docCache.set(key, doc);
        }
        const parsed = await doc;
        if (!parsed) return null;
        return await renderDocument(parsed, Math.min(at, parsed.pageCount - 1));
      } catch (e) {
        return null;
      }
    })();
    pageCache.set(pageKey, job);
    return job;
  }

  /* 검사용 — 같은 바이트를 어디까지 읽었는지 돌려준다(화면에는 쓰지 않는다). */
  async function debugInfo(bytes) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const { objs } = parseObjects(src);
    await expandObjectStreams(objs);
    const pages = collectPages(objs);
    const page = pages[0] || null;
    const out = { n: objs.size, pageNum: page ? page.num : null, pageCount: pages.length };
    if (page) {
      out.dict = page.dict.slice(0, 160);
      const cm = /\/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)/.exec(page.dict);
      out.contents = cm ? cm[1] : null;
      if (cm) {
        const refs = (cm[1].match(/\d+\s+0\s+R/g) || []).map((x) => Number(x.split(/\s+/)[0]));
        const o = objs.get(refs[0]);
        out.hasObj = !!o;
        if (o) {
          out.filters = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(o.dict);
          const data = await streamBytes(o);
          out.dataLen = data ? data.length : null;
        }
      }
    }
    return out;
  }

  /** 그리지 않고 쪽 수만 센다(카드가 `1 / N` 을 먼저 알 수 있게). */
  async function pageCountOf(bytes) {
    try {
      const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const doc = await parseDocument(src);
      return doc ? doc.pageCount : 0;
    } catch (e) {
      return 0;
    }
  }

  const api = { previewFirstPage, previewUrl, pageCountOf, debugInfo, version: 'v40.5' };
  if (typeof window !== 'undefined') window.OOGPdf = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
