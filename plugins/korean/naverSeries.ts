import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { load as loadCheerio } from 'cheerio';

const SITE = 'https://series.naver.com';
const MOBILE_SITE = 'https://m.series.naver.com';
const DESKTOP_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Referer: `${SITE}/`,
};
const MOBILE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  Referer: `${MOBILE_SITE}/`,
};
const MAX_PAGES = 200;

type NaverVolume = {
  volumeNo?: number;
  volumeName?: string | null;
  upperOriginalProductId?: string;
  freeYn?: string;
};

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const sleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

async function getText(url: string, headers: Record<string, string>) {
  const response = await fetchApi(url, { headers });
  if (!response.ok) throw new Error(`Naver returned HTTP ${response.status}`);
  return response.text();
}

class NaverSeriesPlugin implements Plugin.PluginBase {
  id = 'naverSeries';
  name = 'Naver Series';
  icon = 'src/kr/naverSeries/icon.png';
  site = SITE;
  version = '1.7.0';

  parseList(html: string): Plugin.NovelItem[] {
    const $ = loadCheerio(html);
    const found = new Map<string, Plugin.NovelItem>();
    $('a[href*="detail.series"]').each((_, el) => {
      const match = $(el)
        .attr('href')
        ?.match(/[?&](productNo|originalProductId)=(\d+)/);
      if (!match) return;
      const [, key, value] = match;
      const id = `${key}=${value}`;
      const img = $(el).find('img').first();
      const item = found.get(id) ?? {
        name: '',
        path: `/novel/detail.series?${id}`,
      };
      item.name ||= (img.attr('alt') || $(el).attr('title') || $(el).text())
        .replace(/\s+/g, ' ')
        .trim();
      item.cover ||= img.attr('data-src') || img.attr('src');
      found.set(id, item);
    });
    return [...found.values()].filter(item => item.name);
  }

  async popularNovels(
    pageNo: number,
    options?: Plugin.PopularNovelsOptions,
  ): Promise<Plugin.NovelItem[]> {
    // "Latest" in LNReader shows Naver's hourly free list.
    const urls = options?.showLatestNovels
      ? [
          `${SITE}/novel/specialFreeList.series?specialFreeTypeCode=HOURLYFREE&page=${pageNo}`,
        ]
      : [
          `${SITE}/novel/categoryProductList.series?categoryTypeCode=all&page=${pageNo}`,
          `${SITE}/novel/top100List.series?page=${pageNo}`,
        ];

    const problems: string[] = [];
    for (const url of urls) {
      try {
        const html = await getText(url, DESKTOP_HEADERS);
        const novels = this.parseList(html);
        if (novels.length) return novels;
        const title = loadCheerio(html)('title').text().trim();
        const at = html.search(/detail\.series|productNo|originalProductId/);
        const sample =
          at < 0
            ? 'no novel links at all'
            : html.slice(Math.max(0, at - 80), at + 120).replace(/\s+/g, ' ');
        problems.push(`no novels on "${title}": ${sample}`);
      } catch (error) {
        problems.push(String(error));
      }
    }
    if (pageNo > 1) return [];
    throw new Error(`Naver list failed: ${problems.join('; ')}`);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const url = `${SITE}/search/search.series?t=novel&q=${encodeURIComponent(searchTerm)}&page=${pageNo}`;
    return this.parseList(await getText(url, DESKTOP_HEADERS));
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const html = await getText(`${SITE}${novelPath}`, DESKTOP_HEADERS);
    const productNo = (novelPath.match(/productNo=(\d+)/) ??
      html.match(/data-url="[^"]*productNo=(\d+)/) ??
      html.match(/productNo=(\d+)/))?.[1];
    if (!productNo) throw new Error(`No productNo for ${novelPath}`);

    const $ = loadCheerio(html);
    const meta = (property: string) =>
      $(`meta[property="og:${property}"]`).attr('content')?.trim();
    const info = (label: string) =>
      $('li, dl')
        .find('span, dt')
        .filter((_, el) => $(el).text().trim() === label)
        .first()
        .next()
        .text()
        .trim() || undefined;

    const chapters: Plugin.ChapterItem[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      await sleep(500);
      const json = await getText(
        `${SITE}/novel/volumeList.series?productNo=${productNo}&sortOrder=ASC&page=${page}`,
        DESKTOP_HEADERS,
      );
      let volumes: NaverVolume[];
      try {
        volumes = JSON.parse(json)?.resultData ?? [];
      } catch {
        throw new Error('Naver sent a web page instead of the chapter list.');
      }
      const before = chapters.length;
      for (const volume of volumes) {
        const contentId = volume.upperOriginalProductId;
        const no = volume.volumeNo;
        if (!contentId || !no) continue;
        const path = `/viewer/contents/${contentId}?volumeNo=${no}`;
        if (seen.has(path)) continue;
        seen.add(path);
        const title = volume.volumeName?.trim() || `${no}화`;
        chapters.push({
          name: volume.freeYn === 'Y' ? title : `🔒 ${title}`,
          path,
          chapterNumber: no,
        });
      }
      if (chapters.length === before) break;
    }

    return {
      path: novelPath,
      name: meta('title') || 'Unknown title',
      cover: meta('image'),
      summary: meta('description'),
      author: info('글'),
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const wanted = chapterPath.match(/volumeNo=(\d+)/)?.[1];
    const body = await getText(`${MOBILE_SITE}${chapterPath}`, MOBILE_HEADERS);
    const $ = loadCheerio(body);

    const got = body.match(/Header_volume__[^>]*>(\d+)화</)?.[1];
    if (got && wanted && got !== wanted) {
      throw new Error(
        `Naver's website returned chapter ${got} instead of ${wanted}. Read this one in the Naver app.`,
      );
    }

    const content = $('[class*="ContentsBody_contentBody"]').first();
    content.find('br').replaceWith('\n');
    content.find('p, h1, h2').append('\n');
    const lines = content
      .text()
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    if (!lines.length) {
      throw new Error('No chapter text. It may be locked or app-only.');
    }
    return lines.map(line => `<p>${escapeHtml(line)}</p>`).join('');
  }

  resolveUrl = (path: string) =>
    (path.startsWith('/viewer/') ? MOBILE_SITE : SITE) + path;
}

export default new NaverSeriesPlugin();
