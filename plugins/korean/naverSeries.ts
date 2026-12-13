import { fetchApi, fetchText } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters } from '@libs/filterInputs';
import { load as loadCheerio } from 'cheerio';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

const DESKTOP_HEADERS = { 'User-Agent': DESKTOP_UA, 'Referer': 'https://series.naver.com/' };
const MOBILE_HEADERS = { 'User-Agent': MOBILE_UA, 'Referer': 'https://m.series.naver.com/' };

const MOBILE_SITE = 'https://m.series.naver.com';
const REQUEST_DELAY_MS = 1000;
const MAX_VOLUME_PAGES = 200;

// Naver's API is inconsistent with free flags. Leave this false to see all chapters.
const ONLY_FREE_CHAPTERS = false; 

const LOCK_MARKERS = ['이용권을 선택하세요', '잘못된 경로입니다', '앱 설치가 필요합니다'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));

const escapeHtml = (text: string): string => 
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const toParagraphs = (text: string): string =>
  text.split('\n').map(line => line.trim()).filter(Boolean).map(line => `<p>${escapeHtml(line)}</p>`).join('');

const cleanText = (text: string): string =>
  text.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

const toIsoDate = (raw?: string): string | undefined => {
  if (!raw) return undefined;
  const m = raw.match(/^(\d{4})[-./](\d{2})[-./](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return undefined;
  const [, y, mo, d, h = '00', mi = '00', s = '00'] = m;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}+09:00`;
};

// 🚨 FIX: Changed from interface to type to satisfy the linter
type NaverVolume = {
  volumeName?: string;
  volumeNo?: number;
  upperOriginalProductId?: string | number;
  serviceStartDate?: string;
  [key: string]: unknown;
};

const findVolumeList = (value: unknown, parentKey = ''): NaverVolume[] | undefined => {
  if (Array.isArray(value)) {
    const isVolumeArray = parentKey.toLowerCase().includes('volumelist') ||
      value.some(item => item !== null && typeof item === 'object' && 'volumeName' in item);
    if (isVolumeArray) return value as NaverVolume[];
    for (const item of value) {
      const found = findVolumeList(item);
      if (found) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const found = findVolumeList(child, key);
      if (found) return found;
    }
  }
  return undefined;
};

const isFreeVolume = (item: NaverVolume): boolean => {
  if (item.free === true || item.freeYn === true || item.saleFree === true) return true;
  if (item.salePrice === 0 || item.salePrice === '0' || item.price === 0 || item.price === '0') return true;
  if (item.volumeType === 'FREE' || item.volumeTypeCode === 'FREE') return true;
  return false;
};

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

class NaverSeriesPlugin implements Plugin.PluginBase {
  id = 'naverSeries';
  name = 'Naver Series';
  icon = 'src/ko/naverSeries/icon.png';
  site = 'https://series.naver.com';
  version = '1.4.0';

  filters: Filters | undefined = undefined;
  imageRequestInit?: Plugin.ImageRequestInit | undefined = undefined;
  webStorageUtilized?: boolean;

  private parseNovelList(html: string): Plugin.NovelItem[] {
    const $ = loadCheerio(html);
    const found = new Map<string, Plugin.NovelItem>();

    $('a[href*="productNo="]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const id = href.match(/detail\.series\?(?:.*&)?productNo=(\d+)/)?.[1];
      if (!id) return;

      const img = $(el).find('img').first();
      const name = (img.attr('alt') || $(el).attr('title') || $(el).text()).replace(/\s+/g, ' ').trim();
      const cover = img.attr('data-src') || img.attr('src');

      const item = found.get(id) ?? { name: '', path: `/novel/detail.series?productNo=${id}`, cover: '' };
      if (!item.name && name) item.name = name;
      if (!item.cover && cover) item.cover = cover.startsWith('//') ? `https:${cover}` : cover;
      found.set(id, item);
    });

    return [...found.values()].filter(item => item.name);
  }

  async popularNovels(pageNo: number): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    const html = await fetchText(`${MOBILE_SITE}/novel/recommendList.series?bannerChanged=false`, { headers: MOBILE_HEADERS });
    return this.parseNovelList(html);
  }

  async searchNovels(searchTerm: string, pageNo: number): Promise<Plugin.NovelItem[]> {
    const url = `${this.site}/search/search.series?t=novel&q=${encodeURIComponent(searchTerm)}&page=${pageNo}`;
    const html = await fetchText(url, { headers: DESKTOP_HEADERS });
    return this.parseNovelList(html);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const novel: Plugin.SourceNovel = { path: novelPath, name: 'Untitled', chapters: [] };
    const productNo = novelPath.match(/productNo=(\d+)/)?.[1];
    if (!productNo) throw new Error(`Could not find productNo in path: ${novelPath}`);

    const detailResponse = await fetchApi(`${this.site}/novel/detail.series?productNo=${productNo}`, { headers: DESKTOP_HEADERS });
    if (!detailResponse.ok) throw new Error(`Failed to fetch novel details: HTTP ${detailResponse.status}`);
    
    const $ = loadCheerio(await detailResponse.text());
    novel.name = $('meta[property="og:title"]').attr('content')?.replace(/\s*[-|:]\s*네이버\s*시리즈.*$/, '').trim() || 'Unknown Title';
    novel.cover = $('meta[property="og:image"]').attr('content')?.trim();
    novel.summary = $('meta[property="og:description"]').attr('content')?.trim();

    const getInfo = (label: string): string =>
      $('dl.txt_info dt').filter((_, element) => $(element).text().trim() === label).first().next('dd').text().trim();
    novel.author = getInfo('작가') || undefined;
    novel.genres = getInfo('장르') || undefined;

    const chapters: Plugin.ChapterItem[] = [];
    const seenPaths = new Set<string>();
    let chapterIndex = 1;

    for (let page = 1; page <= MAX_VOLUME_PAGES; page++) {
      await sleep(REQUEST_DELAY_MS);
      const apiResponse = await fetchApi(`${this.site}/novel/volumeList.series?productNo=${productNo}&sortOrder=ASC&totalCount=9999&page=${page}`, { headers: DESKTOP_HEADERS });
      if (!apiResponse.ok) break;

      let volumeList: NaverVolume[] = [];
      try {
        volumeList = findVolumeList(JSON.parse(await apiResponse.text())) ?? [];
      } catch (error) {
        throw new Error(`Failed to parse chapter API: ${String(error)}`);
      }

      let addedOnThisPage = 0;
      for (const item of volumeList) {
        const contentId = item.upperOriginalProductId;
        if (!contentId) continue;

        if (ONLY_FREE_CHAPTERS && !isFreeVolume(item)) continue;

        const volumeNo = item.volumeNo ?? chapterIndex;
        const chapterPath = `/viewer/contents/${contentId}?volumeNo=${volumeNo}`;
        if (seenPaths.has(chapterPath)) continue;
        seenPaths.add(chapterPath);

        chapters.push({
          name: item.volumeName?.trim() || `Chapter ${chapterIndex}`,
          path: chapterPath,
          chapterNumber: volumeNo,
          releaseTime: toIsoDate(item.serviceStartDate),
        });
        chapterIndex++;
        addedOnThisPage++;
      }
      if (addedOnThisPage === 0) break;
    }

    novel.chapters = chapters;
    return novel;
  }

  private extractFromDom(body: string): string {
    const $ = loadCheerio(body);
    const content = $('[class*="ContentsBody_contentBody"]').first();
    if (!content.length) return '';
    content.find('br').replaceWith('\n');
    content.find('p, h1, h2').append('\n');
    return cleanText(content.text());
  }

  private extractFromNextData(body: string): string {
    const scriptRegex = /self\.__next_f\.push\(\[1,\s*"((?:\\.|[^"\\])*)"\]\)/g;
    let html = '';
    let match: RegExpExecArray | null;
    while ((match = scriptRegex.exec(body)) !== null) {
      try {
        const decoded: string = JSON.parse(`"${match[1]}"`);
        if (/<p[\s>]|<br/i.test(decoded)) html += decoded;
      } catch (e) {
        // 🚨 FIX: Ignore malformed chunks to satisfy the linter
        void e; 
      }
    }
    if (!html) return '';
    const $ = loadCheerio(`<div>${html}</div>`);
    $('br').replaceWith('\n');
    $('p, h1, h2').append('\n');
    return cleanText($.text());
  }

  async parseChapter(chapterPath: string): Promise<string> {
    await sleep(REQUEST_DELAY_MS);
    const requestedVol = chapterPath.match(/volumeNo=(\d+)/)?.[1];
    const body = await fetchText(this.resolveUrl(chapterPath), { headers: MOBILE_HEADERS });

    // Safety check for Naver's SSR bug
    const volMatch = body.match(/Header_volume__[^>]*>(\d+)화</);
    if (volMatch && requestedVol && volMatch[1] !== requestedVol) {
      throw new Error(`This chapter is locked by Naver. (Server returned Ch. ${volMatch[1]} instead of Ch. ${requestedVol}). You can only read the free preview on the web.`);
    }

    const text = this.extractFromDom(body) || this.extractFromNextData(body);
    if (text.length < 30) {
      if (LOCK_MARKERS.some(marker => body.includes(marker))) throw new Error('This chapter is locked or app-only.');
      throw new Error('Chapter content could not be extracted.');
    }

    return toParagraphs(text);
  }

  resolveUrl = (path: string): string => {
    if (/^https?:\/\//i.test(path)) return path;
    if (path.startsWith('/viewer/')) return `${MOBILE_SITE}${path}`;
    return new URL(path, this.site).toString();
  };
}

export default new NaverSeriesPlugin();
