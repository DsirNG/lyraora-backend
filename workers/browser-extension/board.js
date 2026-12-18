// This function runs in the active tab's isolated world. Keep it self-contained.
export function readVisibleBoard() {
  const zh = location.origin === 'https://www.zhihu.com' && /^\/hot\/?$/.test(location.pathname);
  const red = location.origin === 'https://www.xiaohongshu.com' && /^\/(explore|search_result)\/?$/.test(location.pathname);
  if ((!zh && !red) || document.visibilityState !== 'visible') return null;
  const visible = el => {
    if (!el || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  if ([...document.querySelectorAll('dialog[open], [role="dialog"], .SignFlowModal, .login-container')].some(visible)) return null;
  const root = zh ? document.querySelector('.HotList-list') :
    [...document.querySelectorAll('.hot-list, .hot-search, .hotspot-list, [data-testid="hot-list"]')]
      .find(el => [...el.querySelectorAll('h2,h3,.title,.hot-title,.header')].some(h => visible(h) && /^(小红书)?(热搜榜?|热点榜|热榜)$/.test(h.innerText.trim())));
  if (!root) return null;
  const items = [];
  for (const row of root.querySelectorAll(zh ? '.HotItem' : 'li,.hot-item,.hot-search-item,[data-testid="hot-item"]')) {
    const index = row.querySelector(zh ? '.HotItem-rank' : '.rank,.index,.hot-rank,[data-testid="rank"]');
    const label = row.querySelector(zh ? '.HotItem-title' : '.keyword,.hot-word,.name,.title,[data-testid="keyword"]');
    if (!visible(index) || !visible(label)) continue;
    const rank = Number(index.innerText.trim());
    const title = label.innerText.replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
    if (!Number.isInteger(rank) || rank < 1 || rank > 100 || !title || title.length > 140 || items.some(i => i.rank === rank || i.title === title)) continue;
    const item = {rank, title};
    if (zh) {
      const link = row.querySelector('a[href*="/question/"]');
      if (link?.origin !== location.origin || !/^\/question\/\d+$/.test(link.pathname)) continue;
      item.url = location.origin + link.pathname;
    }
    items.push(item);
    if (items.length === 10) break;
  }
  return items.length ? {platform: zh ? 'zhihu' : 'xiaohongshu', observedAt: Date.now(), items} : null;
}

export function initBoard(getLang) {
  const byId = id => document.getElementById(id);
  const copy = {
    zh: ['选题研究', '知乎热榜', '小红书', '请在官网自行登录并打开热榜，仅在平台允许时读取当前屏幕可见条目。', '预览当前榜单', '未识别到可见榜单。请检查登录、榜单和页面权限；推荐流不导入。', '带到新选题草稿（不发送）', '打开草稿失败，请重试。'],
    en: ['Topic research', 'Zhihu hot list', 'Xiaohongshu', 'Sign in on the site and open its chart. Preview visible entries only where permitted.', 'Preview visible chart', 'No visible chart detected. Check sign-in, chart and site access. Recommendations are excluded.', 'Open new draft (no send)', 'Could not open draft. Try again.'],
  };
  let snapshot;
  let error = 0;
  const render = () => {
    const labels = copy[getLang()];
    ['research','zhBoard','redBoard','boardHint','previewBoard',null,'useBoard'].forEach((id,i) => { if (id) byId(id).textContent = labels[i]; });
    byId('boardResult').textContent = error ? labels[error] : snapshot ? snapshot.items.map(i => `${i.rank}. ${i.title}${i.url ? '\n' + i.url : ''}`).join('\n') : '';
    byId('useBoard').hidden = !snapshot;
  };
  byId('zhBoard').onclick = () => chrome.tabs.create({url:'https://www.zhihu.com/hot'});
  byId('redBoard').onclick = () => chrome.tabs.create({url:'https://www.xiaohongshu.com/explore'});
  byId('previewBoard').onclick = async () => {
    snapshot = null;
    error = 0;
    render();
    byId('previewBoard').disabled = true;
    try {
      const [tab] = await chrome.tabs.query({active:true, currentWindow:true});
      if (!/^https:\/\/www\.(zhihu\.com\/hot|xiaohongshu\.com\/(explore|search_result))\/?([?#]|$)/.test(tab?.url)) throw new Error('unsupported');
      const [frame] = await chrome.scripting.executeScript({target:{tabId:tab.id}, func:readVisibleBoard});
      snapshot = frame?.result;
    } catch { snapshot = null; }
    if (!snapshot) error = 5;
    byId('previewBoard').disabled = false;
    render();
  };
  byId('useBoard').onclick = async () => {
    if (!snapshot) return;
    try {
      // Fragment is not sent to the HTTP server. The composer clears it on import.
      await chrome.tabs.create({url:'https://lyraora.com/app#topic-board=' + encodeURIComponent(JSON.stringify(snapshot))});
      window.close();
    } catch { error = 7; snapshot = null; render(); }
  };
  return render;
}
