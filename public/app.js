/** MetaVid 前端：全程 DOM API + textContent，不用 innerHTML 插值 */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const input = $('url-input');
  const parseBtn = $('parse-btn');
  const clearBtn = $('clear-btn');
  const msg = $('msg');
  const result = $('result');
  const historyBox = $('history');
  const histList = $('hist-list');
  const HIST_KEY = 'metavid.history.v1';
  const MAX_HIST = 8;

  function showMsg(text, kind = 'err', note = '') {
    msg.className = 'msg ' + kind;
    msg.textContent = text;
    if (note) {
      const small = document.createElement('small');
      small.textContent = note;
      msg.appendChild(small);
    }
  }
  function hideMsg() { msg.className = 'msg'; msg.textContent = ''; }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  }

  /** 只接受 https 直链；下载统一走同源代理，避免外部字符串直接变成 href */
  function downloadHref(mediaUrl, filename) {
    if (!/^https:\/\//i.test(String(mediaUrl))) return null;
    return '/api/download?u=' + encodeURIComponent(mediaUrl) + '&filename=' + encodeURIComponent(filename || 'meta-video');
  }

  function readHistory() {
    try {
      const v = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch { return []; }
  }
  function writeHistory(list) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(list.slice(0, MAX_HIST))); } catch { /* 隐私模式下忽略 */ }
  }
  function renderHistory() {
    const list = readHistory();
    histList.textContent = '';
    if (!list.length) { historyBox.style.display = 'none'; return; }
    historyBox.style.display = 'block';
    for (const item of list) {
      const a = el('a', 'hist-item', String(item.title || item.url));
      a.href = '#';
      a.title = String(item.url || '');
      a.addEventListener('click', ev => {
        ev.preventDefault();
        input.value = String(item.url || '');
        parse();
      });
      histList.appendChild(a);
    }
  }
  function pushHistory(url, title) {
    const list = readHistory().filter(x => x.url !== url);
    list.unshift({ url: String(url), title: String(title || url).slice(0, 80) });
    writeHistory(list);
    renderHistory();
  }

  function hideResult() {
    result.classList.remove('show');
    result.textContent = '';
  }

  function render(data) {
    result.textContent = '';
    const platformName = data.platform === 'instagram' ? 'Instagram' : 'Facebook';
    const medias = Array.isArray(data.medias) ? data.medias : [];

    for (let idx = 0; idx < medias.length; idx++) {
      const m = medias[idx];
      const card = el('div', 'card');

      if (m.cover && /^https:\/\//i.test(m.cover)) {
        const img = el('img', 'cover');
        img.src = m.cover;
        img.alt = '视频封面';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        card.appendChild(img);
      }

      const body = el('div', 'card-body');
      body.appendChild(el('span', 'platform', platformName + (medias.length > 1 ? ` · 第 ${idx + 1}/${medias.length} 段` : '')));
      body.appendChild(el('h2', '', data.title || `${platformName} 视频`));
      if (data.author) body.appendChild(el('p', 'who', '@' + data.author));
      card.appendChild(body);

      const block = el('div', 'media-block');
      block.appendChild(el('h3', '', m.kind === 'image' ? '图片' : '下载'));
      const list = el('div', 'dl-list');

      if (m.kind === 'image') {
        const urls = Array.isArray(m.urls) && m.urls.length ? m.urls : [m.url];
        for (const u of urls) {
          const href = downloadHref(u, (data.title || 'image').slice(0, 60));
          if (!href) continue;
          const a = el('a', 'dl-btn primary', '下载图片');
          a.href = href;
          a.setAttribute('download', '');
          list.appendChild(a);
          break;
        }
      } else {
        const variants = Array.isArray(m.variants) ? m.variants : [];
        variants.forEach((v, i) => {
          const href = downloadHref(v.url, (data.title || 'meta-video').slice(0, 60));
          if (!href) return;
          const a = el('a', 'dl-btn' + (i === 0 ? ' primary' : ''), '下载 ' + (v.quality || `档位 ${i + 1}`));
          a.href = href;
          a.setAttribute('download', '');
          list.appendChild(a);
        });
      }
      block.appendChild(list);
      block.appendChild(el('p', 'expire', '直链带平台签名、有效期通常只有几小时。若下载失败，重新解析一次即可。'));
      card.appendChild(block);
      result.appendChild(card);
    }
    result.classList.add('show');
  }

  async function parse() {
    const raw = input.value.trim();
    if (!raw) { showMsg('先粘贴一条 Facebook 或 Instagram 链接'); return; }

    hideMsg();
    hideResult();
    parseBtn.disabled = true;
    parseBtn.textContent = '解析中…';
    try {
      const r = await fetch('/api/parse?url=' + encodeURIComponent(raw), { headers: { Accept: 'application/json' } });
      const payload = await r.json().catch(() => ({}));
      if (!r.ok || payload.code !== 0) {
        const note = payload.hint
          ? `${payload.hint}${payload.diagnosis ? '（自检：' + payload.diagnosis.mode + '）' : ''}`
          : '';
        showMsg(payload.error || '解析失败，请稍后重试', 'err', note);
        return;
      }
      render(payload.data);
      pushHistory(raw, payload.data.title);
    } catch (e) {
      showMsg('连不上服务：' + String(e && e.message ? e.message : e));
    } finally {
      parseBtn.disabled = false;
      parseBtn.textContent = '解析';
    }
  }

  parseBtn.addEventListener('click', parse);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') parse(); });
  clearBtn.addEventListener('click', () => {
    input.value = '';
    hideMsg();
    hideResult();
    input.focus();
  });
  $('clear-history').addEventListener('click', () => {
    try { localStorage.removeItem(HIST_KEY); } catch { /* noop */ }
    hideResult();
    renderHistory();
  });

  renderHistory();
})();
