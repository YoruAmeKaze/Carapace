import * as cheerio from 'cheerio';

const HOME = 'https://jw.cqupt.edu.cn/';
const MAX_BYTES = 2_000_000;

function allowedUrl(value) {
  try {
    const url = new URL(value, HOME);
    return url.protocol === 'https:' && url.hostname === 'jw.cqupt.edu.cn' && !url.port && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function parseNotices(html) {
  const $ = cheerio.load(html);
  const list = $('h3.wl').filter((_, el) => $(el).text().includes('通知')).first().parent('.title').next('ul.h2li').first();
  if (!list.length) throw new Error('NOTICE_LAYOUT_CHANGED');
  const records = [];
  const seen = new Set();
  list.find('li a').each((_, el) => {
    const anchor = $(el);
    const title = anchor.find('h3').first().text().trim();
    const url = allowedUrl(anchor.attr('href')?.trim() || '');
    if (!title || !anchor.attr('href')?.trim() || !url || seen.has(url)) return;
    seen.add(url);
    const day = anchor.find('.date span').first().text().trim();
    const month = /^(\d{4})-(\d{1,2})$/.exec(anchor.find('.date p').first().text().trim());
    let publishedAt = null;
    if (month && /^\d{1,2}$/.test(day)) {
      const y = Number(month[1]), m = Number(month[2]), d = Number(day);
      const date = new Date(Date.UTC(y, m - 1, d));
      if (date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d) publishedAt = `${month[1]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    records.push({ title, url, publishedAt });
  });
  if (!records.length) throw new Error('NOTICE_LAYOUT_CHANGED');
  return records;
}

export function parseDetail(html) {
  const $ = cheerio.load(html);
  $('script, style, noscript, iframe, nav, header, footer, form').remove();
  for (const selector of ['.v_news_content', '#vsb_content', '.article-content', '.article_content', '.article', '#article', 'article', 'main']) {
    const text = $(selector).first().text().replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
    if (text) return text.slice(0, 20000);
  }
  throw new Error('NOTICE_DETAIL_LAYOUT_CHANGED');
}

async function fetchHtml(url, fetchImpl) {
  if (!allowedUrl(url)) throw new Error('NOTICE_URL_REJECTED');
  const response = await fetchImpl(url, { headers: { Accept: 'text/html' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`NOTICE_HTTP_${response.status}`);
  if (!response.body) throw new Error('NOTICE_EMPTY_RESPONSE');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error('NOTICE_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

export async function fetchNotices({ limit = 5, includeContent = false } = {}, fetchImpl = fetch) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10 || typeof includeContent !== 'boolean') throw new Error('INVALID_ARGUMENT');
  const records = parseNotices(await fetchHtml(HOME, fetchImpl)).slice(0, limit);
  if (includeContent) {
    for (const item of records) {
      try {
        item.content = parseDetail(await fetchHtml(item.url, fetchImpl));
        item.contentStatus = 'success';
      } catch {
        item.content = null;
        item.contentStatus = 'unavailable';
      }
    }
  }
  return { sourceId: 'cqupt-jwc', fetchedAt: new Date().toISOString(), notices: records };
}
