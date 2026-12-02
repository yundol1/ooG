/* ==========================================================================
 * ooG v40.4 — PDF 첫 쪽 미리보기 (경량 · 외부 라이브러리 없음)
 * --------------------------------------------------------------------------
 *  채팅에 붙은 PDF 파일 카드 위에 **첫 쪽(1페이지) 그림**을 그린다.
 *
 *  왜 직접 그리나
 *   · 단일 파일 번들(`ooG_v40_4.html`)은 **바깥 참조 0건**이어야 한다(file:// 에서도 열린다).
 *     그래서 CDN 의 PDF 뷰어 라이브러리를 불러오지 않는다.
 *   · 브라우저가 PDF 를 보여 주는 창(내장 뷰어)은 그림으로 떠 올릴 수 없다(플러그인).
 *
 *  무엇을 그리나 (PDF 안에서 흔히 쓰는 만큼만)
 *   · 페이지 상자(MediaBox)와 내용 스트림(FlateDecode·ASCIIHexDecode) 읽기
 *   · 선·네모·곡선(f/s/S/B) · 색(rg/RG/g/G/k/K) · 선 굵기(w) · 변환(q/Q/cm)
 *   · 글자(BT/ET · Tf · Td/TD/Tm/T* · Tj/TJ/'/") — 글꼴 파일을 뜯지 않고 기본 글꼴로 그린다
 *   · 그림(XObject /Image · DCTDecode(JPEG) · FlateDecode 8bit RGB/Gray)
 *   · 그 밖의 암호화·특수 필터·이상한 구조는 **조용히 null** — 화면은 PDF 배지로 남는다.
 *
 *  쓰는 법
 *     OOGPdf.previewFirstPage(bytes) -> Promise<{ dataUrl, width, height } | null>
 *     OOGPdf.previewUrl(url)         -> Promise<{ dataUrl, width, height } | null>  (같은 주소는 한 번만)
 * ========================================================================== */
(function () {
  'use strict';

  const PAGE_W = 620;                 /* 그리는 그림의 가로(px) — 카드에서 2배쯤 선명 */
  const urlCache = new Map();         /* 주소 → 결과(또는 null) */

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
        /* JPEG 그대로 — 그림 그리는 쪽(drawXObject)이 Image 로 읽는다. */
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

  function firstPage(objs) {
    const pages = [];
    objs.forEach((o) => {
      if (/\/Type\s*\/Page(?![s\w])/.test(o.dict)) pages.push(o);
    });
    return pages[0] || null;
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

  /* ---------------- 내용 스트림 해석 ---------------- */
  const NUM = /^[-+]?(?:\d+\.?\d*|\.\d+)$/;
  const TOKEN = /\s*(\/[^\s\/\[\]<>(){}]+|<<|>>|\[|\]|\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]*>|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"*][A-Za-z0-9'"*]*)/g;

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

  /* ---------------- 그리기 ---------------- */
  async function renderPage(bytes) {
    const { objs } = parseObjects(bytes);
    await expandObjectStreams(objs);
    const page = firstPage(objs);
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
    if (!source.trim()) return { canvas, width: PAGE_W, height: H, empty: true };

    /* 그림 자원 이름 → 객체 번호 */
    const xobjects = new Map();
    let resDict = '';
    const resRef = refOf(page.dict, 'Resources');
    if (resRef && objs.has(resRef)) resDict = objs.get(resRef).dict;
    else {
      const m = /\/Resources\s*(<<[\s\S]*?>>)/.exec(page.dict);
      if (m) resDict = m[1];
    }
    const xo = /\/XObject\s*(?:(\d+)\s+0\s+R|<<)/.exec(resDict);
    if (xo) {
      /* 자원 사전은 겹쳐 있다(/Font << >> /XObject << >>) — 첫 >> 에서 끊지 말고 짝을 세어 읽는다. */
      let block = xo[2] || '';
      if (!block && xo[0].endsWith('<<')) block = dictAfter(resDict, xo.index + xo[0].length - 2);
      if (!block && xo[1] && objs.has(Number(xo[1]))) block = objs.get(Number(xo[1])).dict;
      /* 이름에는 점이 들어간다(FormXob.a79…) — 글자·숫자·._+- 를 받는다. */
      const re = /\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g;
      let m;
      while ((m = re.exec(block))) xobjects.set(m[1], Number(m[2]));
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
    const colorFrom = (ops, isStroke) => {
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

    const tokens = tokenize(source);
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
        case 'g': case 'rg': case 'k': case 'sc': case 'scn': state.fill = colorFrom(nums, false); break;
        case 'G': case 'RG': case 'K': case 'SC': case 'SCN': state.stroke = colorFrom(nums, true); break;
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
          if (who) await drawXObject(who.v);
          break;
        }
        default: break;
      }
      ops = [];
    }

    async function drawXObject(name) {
      const ref = xobjects.get(name);
      if (!ref || !objs.has(ref)) return;
      const obj = objs.get(ref);
      /* Form XObject 안에 그림 한 장을 두는 PDF(워드·reportlab 등)는 그 Form 을 펼쳐 그린다. */
      if (/\/Subtype\s*\/Form/.test(obj.dict)) {
        const inner = await streamBytes(obj);
        if (!inner) return;
        const txt = latin1(inner);
        const cm = /([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+cm\s*\/([A-Za-z0-9_.+-]+)\s+Do/.exec(txt);
        if (!cm) return;
        let innerRes = obj.dict;
        const rRef = refOf(obj.dict, 'Resources');
        if (rRef && objs.has(rRef)) innerRes = objs.get(rRef).dict;
        const map = new Map();
        const xs = /\/XObject\s*(?:\d+\s+0\s+R|<<)/.exec(innerRes);
        let block = '';
        if (xs) {
          if (xs[0].endsWith('<<')) block = dictAfter(innerRes, xs.index + xs[0].length - 2);
          const r2 = /\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g;
          let mm;
          while ((mm = r2.exec(block))) map.set(mm[1], Number(mm[2]));
        }
        const imageRef = map.get(cm[7]);
        if (!imageRef || !objs.has(imageRef)) return;
        const savedCtm = state.ctm;
        state.ctm = mul(state.ctm, cm.slice(1, 7).map(Number));
        const savedMap = new Map(xobjects);
        xobjects.clear();
        xobjects.set(cm[7], imageRef);
        await drawXObject(cm[7]);
        xobjects.clear();
        savedMap.forEach((v, k) => xobjects.set(k, v));
        state.ctm = savedCtm;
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

    return { canvas, width: PAGE_W, height: H, empty: false };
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

  async function previewFirstPage(bytes) {
    try {
      const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (src.length < 32) return null;
      if (latin1(src.subarray(0, 5)) !== '%PDF-') return null;
      /* 암호화된 PDF 는 그리지 않는다(깔끔한 배지 폴백). */
      if (/\/Encrypt\s/.test(latin1(src.subarray(0, Math.min(src.length, 4096))))) return null;
      const out = await renderPage(src);
      if (!out || !out.canvas) return null;
      return {
        dataUrl: out.canvas.toDataURL('image/png'),
        width: out.width,
        height: out.height,
        empty: !!out.empty
      };
    } catch (e) {
      return null;
    }
  }

  async function previewUrl(url) {
    const key = String(url || '');
    if (!key) return null;
    if (urlCache.has(key)) return urlCache.get(key);
    const job = (async () => {
      try {
        const res = await fetch(key, { mode: 'cors', credentials: 'omit' });
        if (!res.ok) return null;
        const buf = new Uint8Array(await res.arrayBuffer());
        return await previewFirstPage(buf);
      } catch (e) {
        return null;
      }
    })();
    urlCache.set(key, job);
    return job;
  }

  /* 검사용 — 같은 바이트를 어디까지 읽었는지 돌려준다(화면에는 쓰지 않는다). */
  async function debugInfo(bytes) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const { objs } = parseObjects(src);
    const page = firstPage(objs);
    const out = { n: objs.size, pageNum: page ? page.num : null };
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

  const api = { previewFirstPage, previewUrl, debugInfo, version: 'v40.4' };
  if (typeof window !== 'undefined') window.OOGPdf = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
