// ==UserScript==
// @name         哔哩哔哩 · 台词截图拼接
// @namespace    https://github.com/lintmx/bilibili-subtitle-stitch
// @version      0.1.0
// @description  在 B 站视频页快速抓取带字幕的视频帧，完成后进入全屏挑选模式，按“字幕线高度”重叠拼接成连续台词长图，一键复制或下载 PNG。
// @author       DeepSeek Harness
// @match        *://www.bilibili.com/video/*
// @match        *://www.bilibili.com/bangumi/play/*
// @match        *://www.bilibili.com/list/*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  // ============================================================
  // 配置
  // ============================================================
  const CONFIG = {
    hotkey: 'Shift+KeyS',      // 截图快捷键，支持 Shift/Ctrl/Alt/Meta 前缀 + KeyboardEvent.code（如 'Shift+KeyS'、'KeyC'）
    maxCaptures: 150,          // 暂存软上限（超出仅警告）
    warnCaptures: 100,         // 开始内存警告的张数
    jpegQuality: 0.92,         // 暂存 JPEG 质量（1080p 约 300~600KB/张）
    previewMaxWidth: 1280,     // 全屏挑选时预览用帧宽（降采样，省内存）
    previewMaxDim: 8000,       // 预览拼接画布最大边长
    exportMaxDim: 30000,       // 导出拼接画布最大边长（超出自动降采样，浏览器 canvas 上限约 32767）
    defaultLineHeightRatio: 0.08, // 无实测字幕高度时，按画面高度的该比例估算默认“字幕线高度”
  };

  // ============================================================
  // 全局状态
  // ============================================================
  let state = 'idle';          // idle | armed | picking
  let captures = [];           // { dataURL, width, height, ts }[] 按截图顺序
  let panelEl = null;
  let pickerEl = null;
  let pickerState = null;      // { recs, frames, selected[], mode, lineHeight }
  let prevVideoRef = null;
  let prevVideoSrc = null;
  let videoWasPlaying = false;
  let previewRaf = 0;

  // ============================================================
  // 小工具
  // ============================================================
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  function isVisible(el) {
    if (!el || !el.isConnected || !el.getClientRects) return false;
    if (el.getClientRects().length === 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) !== 0;
  }

  let toastTimer = null;
  function toast(msg, ms = 2600) {
    let el = $('#bss-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'bss-toast';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function lockScroll(lock) {
    document.documentElement.style.overflow = lock ? 'hidden' : '';
    document.body.style.overflow = lock ? 'hidden' : '';
  }

  function keyName(hotkey) {
    return hotkey.split('+').map(p => p.replace(/^Key/, '').replace(/^Digit/, '')).join('+');
  }

  // 解析快捷键：'Shift+KeyS' → { shift:true, ctrl:false, alt:false, meta:false, code:'KeyS' }
  function parseHotkey(str) {
    const modMap = {
      shift: 'shift', ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt',
      meta: 'meta', command: 'meta', cmd: 'meta', mod: 'meta',
    };
    const mods = { shift: false, ctrl: false, alt: false, meta: false };
    let code = null;
    for (const p of str.split('+').map(s => s.trim())) {
      const lower = p.toLowerCase();
      if (modMap[lower] !== undefined) { mods[modMap[lower]] = true; continue; }
      code = p;
    }
    return { ...mods, code: code || '' };
  }

  function parseRGBA(str) {
    if (!str) return null;
    const m = str.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const parts = m[1].split(',').map(s => parseFloat(s.trim()));
    if (parts.length < 3 || parts.some(isNaN)) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  }

  // 只解析第一个 text-shadow：offsetX offsetY blur? color?
  function parseTextShadow(str) {
    if (!str || str.trim() === 'none') return null;
    const re = /^(-?[\d.]+(?:px)?)\s+(-?[\d.]+(?:px)?)(?:\s+(-?[\d.]+(?:px)?))?\s*(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}|[a-zA-Z]+)?/;
    const m = str.trim().match(re);
    if (!m) return null;
    const px = v => (v ? parseFloat(v) : 0);
    return { ox: px(m[1]), oy: px(m[2]), blur: px(m[3]), color: m[4] || 'rgba(0,0,0,0.6)' };
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // ============================================================
  // 播放器元素定位（选择器集中于此，B 站改版时优先修补这里）
  // ============================================================
  const VIDEO_SELECTORS = [
    '.bpx-player-container video',
    '.bilibili-player-video-wrap video',
    '#bilibili-player video',
  ];
  const SUBTITLE_SELECTORS = [
    '.bpx-player-subtitle .bpx-player-subtitle-text',
    '.bpx-player-subtitle-text',
    '.bpx-player-video-subtitle .subtitle',
    '.bpx-player-video-subtitle',
    '.bilibili-player-video-subtitle .subtitle',
    '.bilibili-player-video-subtitle',
    '.subtitle',
  ];

  function findPlayerElements() {
    let video = null;
    for (const sel of VIDEO_SELECTORS) {
      const v = $(sel);
      if (v && isVisible(v)) { video = v; break; }
    }
    if (!video) {
      const list = $$('video').filter(isVisible);
      list.sort((a, b) => ((b.videoWidth || 0) * (b.videoHeight || 0)) - ((a.videoWidth || 0) * (a.videoHeight || 0)));
      video = list[0] || null;
    }
    if (!video) return null;

    let subNodes = [];
    for (const sel of SUBTITLE_SELECTORS) {
      const nodes = $$(sel).filter(isVisible);
      if (nodes.length) { subNodes = nodes; break; }
    }
    return { video, subNodes };
  }

  // 把匹配到的字幕节点展平到“叶子文本行”上（多行字幕逐行绘制）
  function collectTextNodes(nodes) {
    const out = [];
    const walk = (el) => {
      const kids = [...el.children];
      if (kids.length === 0) {
        if ((el.textContent || '').trim()) out.push(el);
        return;
      }
      for (const k of kids) walk(k);
    };
    for (const n of nodes) walk(n);
    return out;
  }

  // ============================================================
  // 抓帧（快速路径：video → canvas，再叠加 DOM 字幕文本）
  // ============================================================
  async function captureFrame() {
    const pe = findPlayerElements();
    if (!pe || !pe.video) { toast('未找到视频播放器'); return null; }
    const video = pe.video;
    if (video.readyState < 2) { toast('视频尚未就绪，请稍候再截图'); return null; }

    // 播放中先等一帧，保证拿到最新画面（暂停态直接抓，避免 rVFC 不回调）
    if (!video.paused && typeof video.requestVideoFrameCallback === 'function') {
      await Promise.race([
        new Promise(resolve => video.requestVideoFrameCallback(resolve)),
        new Promise(resolve => setTimeout(resolve, 500)),
      ]);
    }

    const W = video.videoWidth, H = video.videoHeight;
    if (!W || !H) { toast('无法读取视频尺寸'); return null; }

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    try {
      ctx.drawImage(video, 0, 0, W, H);
    } catch (err) {
      console.warn('[B站台词拼接] canvas 绘制被拒绝：', err);
      toast('截图失败：画布被跨域策略污染（CORS），该视频无法截图', 4000);
      return null;
    }

    const lines = collectTextNodes(pe.subNodes);
    const subH = drawSubtitleLines(ctx, video, lines, W, H);

    const dataURL = canvas.toDataURL('image/jpeg', CONFIG.jpegQuality);
    return { dataURL, width: W, height: H, ts: Date.now(), subtitleHeight: Math.round(subH) };
  }

  // 把 DOM 字幕按相对视频的位置/字号绘制到 canvas 上（近似还原样式）
  // 返回本次实际绘制的最大字幕带高度（自然分辨率 px），用于推算默认“字幕线高度”
  function drawSubtitleLines(ctx, video, lines, canvasW, canvasH) {
    const vRect = video.getBoundingClientRect();
    if (!vRect.width || !vRect.height) return 0;
    const scaleX = canvasW / vRect.width;
    const scaleY = canvasH / vRect.height;
    const scale = Math.min(scaleX, scaleY);
    let maxBandH = 0;

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (const line of lines) {
      const r = line.getBoundingClientRect();
      const relLeft = r.left - vRect.left;
      const relTop = r.top - vRect.top;
      if (relLeft + r.width <= 0 || relTop + r.height <= 0 || relLeft >= vRect.width || relTop >= vRect.height) continue;

      const text = (line.textContent || '').trim();
      if (!text) continue;
      const cs = getComputedStyle(line);

      const bandH = r.height * scaleY;
      if (bandH > maxBandH) maxBandH = bandH;

      const fontSize = parseFloat(cs.fontSize) || 16;
      const px = Math.max(8, fontSize * scale);
      const weight = /^\d+$/.test(cs.fontWeight) ? cs.fontWeight : 'normal';
      ctx.font = `${weight} ${px}px ${cs.fontFamily || 'sans-serif'}`;

      const cx = (relLeft + r.width / 2) * scaleX;
      const cy = (relTop + r.height / 2) * scaleY;

      // 半透明背景（AI 字幕常见）
      const bg = parseRGBA(cs.backgroundColor);
      if (bg && bg.a > 0) {
        const padX = px * 0.4, padY = px * 0.25;
        const bw = r.width * scaleX + padX * 2;
        const bh = r.height * scaleY + padY * 2;
        ctx.fillStyle = cs.backgroundColor;
        roundRect(ctx, cx - bw / 2, cy - bh / 2, bw, bh, px * 0.35);
        ctx.fill();
      }

      // 文字描边（-webkit-text-stroke 的 canvas 模拟）
      const strokeColor = cs.getPropertyValue('-webkit-text-stroke-color').trim();
      const strokeW = parseFloat(cs.getPropertyValue('-webkit-text-stroke-width')) || 0;
      if (strokeColor && strokeColor !== 'transparent' && strokeColor !== 'rgba(0, 0, 0, 0)' && strokeW > 0) {
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = Math.max(2, strokeW * scale);
        ctx.strokeText(text, cx, cy);
      }

      // 阴影（text-shadow 简化模拟）
      const shadow = parseTextShadow(cs.textShadow);
      if (shadow) {
        ctx.shadowColor = shadow.color;
        ctx.shadowBlur = shadow.blur * scale;
        ctx.shadowOffsetX = shadow.ox * scale;
        ctx.shadowOffsetY = shadow.oy * scale;
      }

      ctx.fillStyle = cs.color || '#ffffff';
      ctx.fillText(text, cx, cy);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
    }
    ctx.restore();
    return maxBandH;
  }

  // ============================================================
  // 拼接引擎（纯逻辑，便于调参与测试）
  // ============================================================
  // 重叠对齐：第 i 张图偏移 i×o（o = 字幕线高度，即字幕带高度），
  //           使后一张的字幕行恰好排在上一行正下方；最早图片在最前。
  // 平铺：o = H，整帧堆叠无重叠。
  function computeStitchHeight(count, H, mode, lineHeight) {
    if (count <= 0) return 0;
    const o = mode === 'overlap' ? clamp(Math.round(lineHeight), 1, H - 1) : H;
    return H + (count - 1) * o;
  }

  // 通用组装：drawables 尺寸 W×H，第 i 张绘制在 y = i×o。
  // 从后往前绘制，最早的图片最后画（在最前），其底部字幕带不被后续图片遮挡。
  function assemble(drawables, W, H, count, mode, oPx) {
    const o = mode === 'overlap' ? clamp(Math.round(oPx), 1, H - 1) : H;
    const height = H + (count - 1) * o;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, height);
    for (let i = count - 1; i >= 0; i--) {
      ctx.drawImage(drawables[i], 0, i * o);
    }
    return canvas;
  }

  function decodeFrame(rec) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片解码失败'));
      img.src = rec.dataURL;
    });
  }

  // 全尺寸导出拼接：逐张解码→绘制→丢弃，避免同时持有全部位图
  // 超长时自动等比降采样（浏览器 canvas 边长上限约 32767）
  async function buildStitch(recs, mode, lineHeight, maxDim = CONFIG.exportMaxDim) {
    if (!recs.length) return { canvas: null };
    const W0 = recs[0].width, H0 = recs[0].height;
    for (const r of recs) {
      if (r.width !== W0 || r.height !== H0) {
        toast('截图尺寸不一致，无法拼接（请重新截图）', 4000);
        return { canvas: null };
      }
    }
    const o0 = mode === 'overlap' ? clamp(Math.round(lineHeight), 1, H0 - 1) : H0;
    const estH = H0 + (recs.length - 1) * o0;
    const scale = Math.min(1, maxDim / W0, maxDim / estH);
    const W = Math.max(1, Math.round(W0 * scale));
    const H = Math.max(1, Math.round(H0 * scale));
    const o = Math.round(o0 * scale);
    const height = H + (recs.length - 1) * o;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, height);
    // 从后往前绘制，最早的图片在最前（不被遮挡）
    for (let i = recs.length - 1; i >= 0; i--) {
      const img = await decodeFrame(recs[i]);
      ctx.drawImage(img, 0, i * o, W, H);
    }
    return { canvas, width: W, height, downscaled: scale < 1 };
  }

  // 预览拼接（同步，基于已降采样的帧 canvas）
  function buildStitchPreview(frames, mode, lineHeight, maxDim = CONFIG.previewMaxDim) {
    if (!frames.length) return null;
    const W0 = frames[0].width, H0 = frames[0].height;
    const rec0 = frames[0].rec;
    const sFrames = W0 / rec0.width; // 预览帧相对原图的缩放
    const o0 = mode === 'overlap' ? clamp(Math.round(lineHeight), 1, rec0.height - 1) : rec0.height;
    const oP = o0 * sFrames;
    const estH = H0 + (frames.length - 1) * oP;
    const s2 = Math.min(1, maxDim / estH);
    let drawables = frames.map(f => f.canvas);
    let W = W0, H = H0;
    if (s2 < 1) {
      W = Math.max(1, Math.round(W0 * s2));
      H = Math.max(1, Math.round(H0 * s2));
      drawables = frames.map(f => {
        const c = document.createElement('canvas');
        c.width = W;
        c.height = H;
        c.getContext('2d').drawImage(f.canvas, 0, 0, W, H);
        return c;
      });
    }
    return { canvas: assemble(drawables, W, H, frames.length, mode, oP * s2), downscaled: s2 < 1 };
  }

  // 把暂存记录降采样为预览用帧（并发解码，控制内存）
  async function prepareFrames(recs, previewW) {
    const frames = new Array(recs.length);
    let next = 0;
    const worker = async () => {
      while (true) {
        const i = next++;
        if (i >= recs.length) return;
        const rec = recs[i];
        const img = await decodeFrame(rec);
        const scale = Math.min(1, previewW / img.width);
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        frames[i] = { rec, canvas: c, width: c.width, height: c.height };
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    return frames;
  }

  // 默认“字幕线高度”：取各截图实测字幕带高度的中位数（自然分辨率 px）；
  // 全部无字幕时按画面高度 × defaultLineHeightRatio 估算
  function defaultLineHeightFor(recs) {
    const H = recs[0].height;
    const measured = recs.map(r => r.subtitleHeight || 0).filter(h => h > 0);
    let d;
    if (measured.length) {
      const sorted = measured.slice().sort((a, b) => a - b);
      d = sorted[Math.floor(sorted.length / 2)];
    } else {
      d = Math.round(H * CONFIG.defaultLineHeightRatio);
    }
    return clamp(Math.round(d), 1, Math.max(1, H - 1));
  }

  // ============================================================
  // 样式
  // ============================================================
  function injectStyles() {
    if ($('#bss-style')) return;
    const style = document.createElement('style');
    style.id = 'bss-style';
    style.textContent = `
#bss-toast{
  position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;
  background:rgba(20,20,20,.93);color:#fff;padding:8px 16px;border-radius:6px;
  font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  opacity:0;pointer-events:none;transition:opacity .2s;box-shadow:0 2px 12px rgba(0,0,0,.35);
  max-width:80vw;text-align:center;
}
#bss-toast.show{opacity:1;}

#bss-panel{
  position:fixed;top:72px;right:16px;z-index:2147483646;
  background:rgba(23,23,23,.95);color:#e5e5e5;border:1px solid rgba(255,255,255,.12);
  border-radius:8px;padding:10px 12px;min-width:196px;
  font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  box-shadow:0 4px 20px rgba(0,0,0,.45);user-select:none;
}
/* 默认折叠：缩成右缘的图标小标签，不占用页面视觉 */
#bss-panel.collapsed{
  top:40vh;right:0;padding:8px 10px;min-width:0;border-radius:8px 0 0 8px;
  background:rgba(23,23,23,.55);border-right:none;box-shadow:none;opacity:.6;
  cursor:pointer;transition:opacity .15s,background .15s;
}
#bss-panel.collapsed:hover{opacity:1;background:rgba(23,23,23,.8);}
#bss-panel.collapsed .bss-head{margin-bottom:0;}
#bss-panel.collapsed .bss-title-text,
#bss-panel.collapsed .bss-count,
#bss-panel.collapsed .bss-toggle,
#bss-panel.collapsed .bss-btns{display:none;}
#bss-panel.collapsed .bss-title{cursor:pointer;}
#bss-panel.collapsed .bss-title-icon{font-size:16px;}
#bss-panel .bss-head{display:flex;align-items:center;gap:8px;margin-bottom:8px;}
#bss-panel .bss-title{display:flex;align-items:center;gap:8px;font-weight:600;cursor:move;flex:1;min-width:0;}
#bss-panel .bss-count{margin-left:auto;color:#00aeec;font-variant-numeric:tabular-nums;white-space:nowrap;}
#bss-panel .bss-btns{display:flex;gap:6px;flex-wrap:wrap;}
#bss-panel .bss-toggle{
  background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);color:#cfd3da;
  border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;line-height:1.4;white-space:nowrap;
}
#bss-panel .bss-toggle:hover{color:#fff;border-color:#00aeec;background:rgba(0,174,236,.15);}

.bss-btn{
  background:#00aeec;color:#fff;border:none;border-radius:6px;padding:6px 14px;
  font-size:13px;font-family:inherit;cursor:pointer;line-height:1.4;
}
.bss-btn:hover{background:#23c0f5;}
.bss-btn:disabled{opacity:.45;cursor:not-allowed;}
.bss-btn.ghost{background:transparent;border:1px solid #4a4f5a;color:#cfd3da;}
.bss-btn.ghost:hover{border-color:#00aeec;color:#fff;}
.bss-btn.danger{background:#e54d42;}
.bss-btn.danger:hover{background:#ef6355;}

#bss-overlay{
  position:fixed;inset:0;z-index:2147483647;background:#16181d;display:flex;
  font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#e8e8e8;
}
#bss-overlay .bss-left{
  width:300px;min-width:240px;border-right:1px solid #2a2e36;display:flex;flex-direction:column;
  background:#1c1f26;
}
#bss-overlay .bss-left-head{padding:12px 12px 10px;border-bottom:1px solid #2a2e36;}
#bss-overlay .bss-left-head .bss-sel-count{color:#9aa0aa;font-size:12px;margin-left:8px;}
#bss-overlay .bss-tools{display:flex;gap:6px;margin-top:8px;}
#bss-overlay .bss-thumbs{flex:1;overflow-y:auto;padding:10px;display:grid;
  grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px;align-content:start;}
#bss-overlay .bss-thumb{position:relative;border:2px solid transparent;border-radius:6px;overflow:hidden;
  cursor:pointer;background:#000;}
#bss-overlay .bss-thumb img{width:100%;display:block;}
#bss-overlay .bss-thumb .bss-idx{position:absolute;top:4px;left:4px;background:rgba(0,0,0,.7);color:#fff;
  font-size:11px;padding:1px 6px;border-radius:4px;}
#bss-overlay .bss-thumb .bss-order{position:absolute;top:4px;right:4px;background:#00aeec;color:#fff;
  font-size:11px;min-width:18px;text-align:center;padding:1px 3px;border-radius:50%;display:none;
  font-variant-numeric:tabular-nums;}
#bss-overlay .bss-thumb.selected{border-color:#00aeec;}
#bss-overlay .bss-thumb.selected .bss-order{display:block;}
#bss-overlay .bss-thumb .bss-move{position:absolute;right:4px;bottom:4px;display:flex;gap:2px;}
#bss-overlay .bss-move-btn{
  width:22px;height:22px;padding:0;border:none;border-radius:4px;background:rgba(0,0,0,.65);
  color:#fff;font-size:13px;line-height:1;cursor:pointer;
  display:flex;align-items:center;justify-content:center;
}
#bss-overlay .bss-move-btn:hover{background:#00aeec;}
#bss-overlay .bss-move-btn:disabled{opacity:.3;cursor:not-allowed;background:rgba(0,0,0,.35);}
#bss-overlay .bss-hint{color:#6b7280;font-size:11px;margin-top:6px;}

#bss-overlay .bss-right{flex:1;display:flex;flex-direction:column;min-width:0;}
#bss-overlay .bss-preview-wrap{flex:1;display:flex;align-items:center;justify-content:center;
  overflow:hidden;padding:12px;position:relative;}
#bss-overlay .bss-preview{background:#000;box-shadow:0 0 24px rgba(0,0,0,.5);}
#bss-overlay .bss-loading{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  color:#9aa0aa;font-size:15px;}
#bss-overlay .bss-controls{padding:12px 16px;border-top:1px solid #2a2e36;display:flex;
  align-items:center;gap:20px;flex-wrap:wrap;background:#1c1f26;}
#bss-overlay .bss-ctrl-group{display:flex;align-items:center;gap:8px;}
#bss-overlay .bss-slider{width:200px;accent-color:#00aeec;}
#bss-overlay .bss-slider:disabled{opacity:.4;}
#bss-overlay .bss-line-val{min-width:52px;font-variant-numeric:tabular-nums;color:#9aa0aa;font-size:12px;}
#bss-overlay .bss-size{color:#9aa0aa;font-size:12px;font-variant-numeric:tabular-nums;}
#bss-overlay .bss-seg{display:inline-flex;border:1px solid #4a4f5a;border-radius:6px;overflow:hidden;}
#bss-overlay .bss-seg button{background:transparent;color:#cfd3da;border:none;padding:6px 12px;cursor:pointer;
  font-size:13px;font-family:inherit;}
#bss-overlay .bss-seg button.active{background:#00aeec;color:#fff;}
`;
    (document.head || document.documentElement).appendChild(style);
  }

  // ============================================================
  // 页面浮窗（截图模式控制）
  // ============================================================
  function mountPanel() {
    injectStyles();
    const panel = document.createElement('div');
    panel.id = 'bss-panel';
    panel.title = '台词截图拼接（点击展开）';
    panel.innerHTML = `
      <div class="bss-head">
        <div class="bss-title">
          <span class="bss-title-icon">🎬</span>
          <span class="bss-title-text">台词截图拼接</span>
          <span class="bss-count">0 张</span>
        </div>
        <button class="bss-toggle" title="收起浮窗">收起</button>
      </div>
      <div class="bss-btns"></div>`;
    (document.body || document.documentElement).appendChild(panel);
    panelEl = panel;
    makeDraggable(panel, panel.querySelector('.bss-title'));
    bindHotkey();
    // 收起按钮放在拖拽手柄（.bss-title）之外，避免拖拽 handle 的 pointerdown
    // preventDefault 抑制 click 事件导致点击无效
    panel.querySelector('.bss-toggle').addEventListener('click', () => {
      setPanelCollapsed(!panel.classList.contains('collapsed'));
    });
    panel.querySelector('.bss-title').addEventListener('click', () => {
      if (panel.classList.contains('collapsed')) setPanelCollapsed(false);
    });
    setPanelCollapsed(true); // 默认折叠成小图标
    updatePanel();
  }

  function setPanelCollapsed(collapsed) {
    if (!panelEl) return;
    panelEl.classList.toggle('collapsed', collapsed);
    if (collapsed) {
      panelEl.style.left = '';
      panelEl.style.top = '40vh';
      panelEl.style.right = '0';
    } else {
      panelEl.style.left = '';
      panelEl.style.top = '';
      panelEl.style.right = '';
    }
  }

  function updatePanel() {
    if (!panelEl) return;
    const btns = panelEl.querySelector('.bss-btns');
    const count = panelEl.querySelector('.bss-count');
    count.textContent = captures.length + ' 张';
    let html = '';
    if (state === 'idle') {
      html = `<button class="bss-btn" data-pact="arm">开始截图</button>`;
    } else if (state === 'armed') {
      html = `
        <button class="bss-btn" data-pact="capture">截图 (${keyName(CONFIG.hotkey)})</button>
        <button class="bss-btn" data-pact="finish">完成截图</button>
        <button class="bss-btn danger" data-pact="cancel">取消</button>`;
    }
    btns.innerHTML = html;
    btns.querySelectorAll('[data-pact]').forEach(b => {
      b.addEventListener('click', () => onPanelAction(b.dataset.pact));
    });
  }

  function onPanelAction(act) {
    if (act === 'arm') {
      state = 'armed';
      setPanelCollapsed(false); // 进入截图模式时展开浮窗
      toast(`截图模式已开启：播放视频，按 ${keyName(CONFIG.hotkey)} 或点击“截图”抓取字幕帧`);
      updatePanel();
    } else if (act === 'capture') {
      doCapture();
    } else if (act === 'finish') {
      if (!captures.length) { toast('还没有截图'); return; }
      openPicker(captures);
    } else if (act === 'cancel') {
      captures = [];
      state = 'idle';
      setPanelCollapsed(true); // 回到初始态，收起浮窗
      toast('已取消并清空截图');
      updatePanel();
    }
  }

  function bindHotkey() {
    const hk = parseHotkey(CONFIG.hotkey);
    document.addEventListener('keydown', (e) => {
      if (state !== 'armed') return;
      if (e.code !== hk.code) return;
      if (e.shiftKey !== hk.shift || e.ctrlKey !== hk.ctrl || e.altKey !== hk.alt || e.metaKey !== hk.meta) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      e.preventDefault();
      doCapture();
    });
  }

  function makeDraggable(panel, handle) {
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (panel.classList.contains('collapsed')) return; // 折叠态：整块可点击展开，不拖动
      dragging = true;
      const r = panel.getBoundingClientRect();
      ox = r.left; oy = r.top;
      sx = e.clientX; sy = e.clientY;
      try { handle.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      panel.style.left = clamp(ox + e.clientX - sx, 0, window.innerWidth - 60) + 'px';
      panel.style.top = clamp(oy + e.clientY - sy, 0, window.innerHeight - 60) + 'px';
      panel.style.right = 'auto';
    });
    const end = (e) => {
      dragging = false;
      try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* noop */ }
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  async function doCapture() {
    const frame = await captureFrame();
    if (!frame) return;
    captures.push(frame);
    if (captures.length === CONFIG.warnCaptures) {
      toast(`已截 ${captures.length} 张，内存占用较高，建议尽快完成拼接`, 4000);
    } else if (captures.length >= CONFIG.maxCaptures) {
      toast(`已达 ${CONFIG.maxCaptures} 张软上限，请及时完成拼接`, 4000);
    }
    updatePanel();
  }

  // ============================================================
  // 全屏挑选模式
  // ============================================================
  async function openPicker(recs) {
    if (pickerEl) return;
    state = 'picking';

    const video = getAnyVideo();
    videoWasPlaying = !!video && !video.paused;
    if (video) { try { video.pause(); } catch (err) { /* noop */ } }
    lockScroll(true);

    // 若播放器处于全屏，先退出，保证遮罩可见
    if (document.fullscreenElement) {
      try { await document.exitFullscreen(); } catch (err) { /* noop */ }
    }

    const maxLH = Math.max(1, recs[0].height - 1);
    const defLH = defaultLineHeightFor(recs);
    pickerState = { recs, frames: null, selected: recs.map((_, i) => i), mode: 'overlap', lineHeight: defLH };

    const overlay = document.createElement('div');
    overlay.id = 'bss-overlay';
    overlay.innerHTML = `
      <div class="bss-left">
        <div class="bss-left-head">
          <div style="font-weight:600">挑选截图 <span class="bss-sel-count">已选 ${recs.length} / ${recs.length}</span></div>
          <div class="bss-tools">
            <button class="bss-btn ghost" data-act="all">全选</button>
            <button class="bss-btn ghost" data-act="none">全不选</button>
            <button class="bss-btn ghost" data-act="invert">反选</button>
          </div>
          <div class="bss-hint">点击缩略图选择/取消 · ↑↓ 调整拼接顺序</div>
        </div>
        <div class="bss-thumbs"></div>
      </div>
      <div class="bss-right">
        <div class="bss-preview-wrap">
          <canvas class="bss-preview" width="1" height="1"></canvas>
          <div class="bss-loading">加载图片中…</div>
        </div>
        <div class="bss-controls">
          <div class="bss-ctrl-group">
            <span>拼接方式</span>
            <div class="bss-seg">
              <button data-mode="overlap" class="active">重叠对齐</button>
              <button data-mode="tile">不重叠平铺</button>
            </div>
          </div>
          <div class="bss-ctrl-group" title="字幕线高度 = 相邻两行字幕的间距。调到上一行文字下边缘贴着下一行上边缘、台词连续即可">
            <span>字幕线高度</span>
            <input type="range" class="bss-slider" min="1" max="${maxLH}" value="${defLH}" />
            <span class="bss-line-val">${defLH}px</span>
          </div>
          <div class="bss-ctrl-group"><span class="bss-size"></span></div>
          <div class="bss-ctrl-group" style="margin-left:auto">
            <button class="bss-btn" data-act="copy" disabled>复制图片</button>
            <button class="bss-btn" data-act="download" disabled>下载 PNG</button>
            <button class="bss-btn danger" data-act="close">关闭</button>
          </div>
        </div>
      </div>`;
    (document.body || document.documentElement).appendChild(overlay);
    pickerEl = overlay;
    document.addEventListener('keydown', onPickerKey, true);

    // 先挂关闭/模式切换等不依赖帧数据的事件
    overlay.querySelector('[data-act="close"]').addEventListener('click', closePicker);
    overlay.querySelector('.bss-seg').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-mode]');
      if (!btn) return;
      pickerState.mode = btn.dataset.mode;
      overlay.querySelectorAll('.bss-seg button').forEach(b => b.classList.toggle('active', b === btn));
      const slider = overlay.querySelector('.bss-slider');
      slider.disabled = pickerState.mode === 'tile';
      schedulePreview();
    });
    const slider = overlay.querySelector('.bss-slider');
    slider.addEventListener('input', () => {
      pickerState.lineHeight = +slider.value;
      overlay.querySelector('.bss-line-val').textContent = slider.value + 'px';
      schedulePreview();
    });
    overlay.querySelector('.bss-thumbs').addEventListener('click', (e) => {
      const moveBtn = e.target.closest('[data-move]');
      if (moveBtn) {
        const i = +moveBtn.closest('.bss-thumb').dataset.index;
        moveSelected(i, moveBtn.dataset.move === 'up' ? -1 : 1);
        return;
      }
      const t = e.target.closest('.bss-thumb');
      if (!t) return;
      const i = +t.dataset.index;
      const sel = pickerState.selected;
      const p = sel.indexOf(i);
      if (p >= 0) sel.splice(p, 1); else sel.push(i); // 新选中的排在末尾；不按序号重排，保留手动顺序
      syncThumbState();
      schedulePreview();
    });
    overlay.querySelector('.bss-tools').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const n = pickerState.recs.length;
      if (act === 'all') pickerState.selected = Array.from({ length: n }, (_, i) => i);
      else if (act === 'none') pickerState.selected = [];
      else if (act === 'invert') pickerState.selected = Array.from({ length: n }, (_, i) => i).filter(i => !pickerState.selected.includes(i));
      syncThumbState();
      schedulePreview();
    });
    overlay.querySelector('[data-act="copy"]').addEventListener('click', onCopy);
    overlay.querySelector('[data-act="download"]').addEventListener('click', onDownload);
    window.addEventListener('resize', onResize);

    try {
      pickerState.frames = await prepareFrames(recs, CONFIG.previewMaxWidth);
      overlay.querySelector('.bss-loading').remove();
      overlay.querySelector('[data-act="copy"]').disabled = false;
      overlay.querySelector('[data-act="download"]').disabled = false;
      buildThumbs();
      refreshPreview();
    } catch (err) {
      console.warn('[B站台词拼接] 图片解码失败：', err);
      toast('图片解码失败，请重新截图', 4000);
      closePicker();
    }
  }

  function onPickerKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePicker();
    }
  }

  function onResize() {
    if (pickerEl) refreshPreview();
  }

  function buildThumbs() {
    const wrap = pickerEl.querySelector('.bss-thumbs');
    wrap.innerHTML = '';
    const { recs, frames } = pickerState;
    recs.forEach((rec, i) => {
      const item = document.createElement('div');
      item.className = 'bss-thumb';
      item.dataset.index = i;
      const img = document.createElement('img');
      img.alt = `截图 ${i + 1}`;
      img.src = frames[i].canvas.toDataURL('image/jpeg', 0.8);
      const idx = document.createElement('span');
      idx.className = 'bss-idx';
      idx.textContent = i + 1;
      const order = document.createElement('span');
      order.className = 'bss-order';
      const move = document.createElement('div');
      move.className = 'bss-move';
      const up = document.createElement('button');
      up.className = 'bss-move-btn';
      up.dataset.move = 'up';
      up.title = '上移';
      up.textContent = '↑';
      const down = document.createElement('button');
      down.className = 'bss-move-btn';
      down.dataset.move = 'down';
      down.title = '下移';
      down.textContent = '↓';
      move.append(up, down);
      item.append(img, idx, order, move);
      wrap.appendChild(item);
    });
    syncThumbState();
  }

  function moveSelected(index, dir) {
    if (!pickerState) return;
    const sel = pickerState.selected;
    const p = sel.indexOf(index);
    if (p < 0) return; // 未选中的不参与顺序
    const q = p + dir;
    if (q < 0 || q >= sel.length) return;
    const tmp = sel[p];
    sel[p] = sel[q];
    sel[q] = tmp;
    syncThumbState();
    schedulePreview();
  }

  function syncThumbState() {
    if (!pickerEl) return;
    const { selected } = pickerState;
    pickerEl.querySelectorAll('.bss-thumb').forEach(el => {
      const i = +el.dataset.index;
      const order = selected.indexOf(i);
      el.classList.toggle('selected', order >= 0);
      el.querySelector('.bss-order').textContent = order >= 0 ? order + 1 : '';
      const up = el.querySelector('[data-move="up"]');
      const down = el.querySelector('[data-move="down"]');
      if (up) up.disabled = !(order > 0);
      if (down) down.disabled = !(order >= 0 && order < selected.length - 1);
    });
    pickerEl.querySelector('.bss-sel-count').textContent = `已选 ${selected.length} / ${pickerState.recs.length}`;
  }

  function schedulePreview() {
    if (previewRaf) return;
    previewRaf = requestAnimationFrame(() => {
      previewRaf = 0;
      refreshPreview();
    });
  }

  function refreshPreview() {
    if (!pickerEl || !pickerState || !pickerState.frames) return;
    const { frames, selected, mode, lineHeight } = pickerState;
    const selFrames = selected.map(i => frames[i]);
    const pc = pickerEl.querySelector('.bss-preview');
    const wrap = pickerEl.querySelector('.bss-preview-wrap');
    const sizeEl = pickerEl.querySelector('.bss-size');

    if (!selFrames.length) {
      pc.width = 1; pc.height = 1;
      pc.style.width = ''; pc.style.height = '';
      sizeEl.textContent = '未选择图片';
      syncThumbState();
      return;
    }

    const result = buildStitchPreview(selFrames, mode, lineHeight);
    if (!result) { sizeEl.textContent = ''; return; }
    const { canvas } = result;

    pc.width = canvas.width;
    pc.height = canvas.height;
    pc.getContext('2d').drawImage(canvas, 0, 0);

    const cw = Math.max(1, wrap.clientWidth - 24);
    const ch = Math.max(1, wrap.clientHeight - 24);
    const s = Math.min(cw / canvas.width, ch / canvas.height);
    pc.style.width = Math.max(1, canvas.width * s) + 'px';
    pc.style.height = Math.max(1, canvas.height * s) + 'px';

    sizeEl.textContent = `${canvas.width} × ${canvas.height}px · ${selFrames.length} 张${result.downscaled ? '（预览已降采样）' : ''}`;
    syncThumbState();
  }

  function closePicker() {
    if (!pickerEl) return;
    document.removeEventListener('keydown', onPickerKey, true);
    window.removeEventListener('resize', onResize);
    pickerEl.remove();
    pickerEl = null;
    pickerState = null;
    lockScroll(false);
    state = 'armed';
    const video = getAnyVideo();
    if (video && videoWasPlaying) {
      video.play().catch(() => { /* noop */ });
    }
    updatePanel();
  }

  async function onCopy() {
    if (!pickerState) return;
    const recs = pickerState.selected.map(i => pickerState.recs[i]);
    if (!recs.length) { toast('请先选择至少一张截图'); return; }
    const mode = pickerState.mode, lineHeight = pickerState.lineHeight;
    const btn = pickerEl.querySelector('[data-act="copy"]');
    btn.disabled = true;
    toast('正在生成拼接图…', 60000);
    try {
      const { canvas, downscaled } = await buildStitch(recs, mode, lineHeight);
      if (!canvas) return;
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      if (navigator.clipboard && window.ClipboardItem) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        toast(downscaled ? '已复制（超长已自动降采样）' : '已复制拼接图到剪贴板');
      } else {
        toast('当前浏览器不支持复制图片，请使用下载');
      }
    } catch (err) {
      console.warn('[B站台词拼接] 复制失败：', err);
      toast('复制失败：浏览器未授权剪贴板，请使用下载', 4000);
    } finally {
      if (pickerEl) btn.disabled = false;
    }
  }

  async function onDownload() {
    if (!pickerState) return;
    const recs = pickerState.selected.map(i => pickerState.recs[i]);
    if (!recs.length) { toast('请先选择至少一张截图'); return; }
    const mode = pickerState.mode, lineHeight = pickerState.lineHeight;
    const btn = pickerEl.querySelector('[data-act="download"]');
    btn.disabled = true;
    toast('正在生成…', 60000);
    try {
      const { canvas, downscaled } = await buildStitch(recs, mode, lineHeight);
      if (!canvas) return;
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bilibili-subtitle-stitch-${Date.now()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      toast(downscaled ? '已下载（超长已自动降采样）' : '已下载拼接图');
    } catch (err) {
      console.warn('[B站台词拼接] 下载失败：', err);
      toast('下载失败：' + err.message, 4000);
    } finally {
      if (pickerEl) btn.disabled = false;
    }
  }

  // ============================================================
  // 初始化与视频切换检测
  // ============================================================
  function getAnyVideo() {
    const pe = findPlayerElements();
    return pe ? pe.video : null;
  }

  function watchVideoChange() {
    const check = () => {
      const video = getAnyVideo();
      const src = video ? (video.currentSrc || video.src || '') : '';
      // 视频短暂消失（播放器重建）时保留旧引用，待新视频出现后判定切换
      const changed = video && prevVideoRef && (video !== prevVideoRef || (prevVideoSrc && src !== prevVideoSrc));
      if (video) { prevVideoRef = video; prevVideoSrc = src; }
      if (changed && state !== 'picking') {
        captures = [];
        state = 'idle';
        setPanelCollapsed(true);
        updatePanel();
        toast('检测到视频切换，截图已清空');
      }
    };
    const obs = new MutationObserver(() => check());
    const root = document.body || document.documentElement;
    obs.observe(root, { childList: true, subtree: true });
    setInterval(check, 3000);
    check();
  }

  function init() {
    injectStyles();
    mountPanel();
    watchVideoChange();
    console.log('[B站台词拼接] 已加载（v0.1.0）');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
