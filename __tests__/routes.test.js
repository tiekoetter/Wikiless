const express = require('express');
const request = require('supertest');
const cookieParser = require('cookie-parser');
const bodyParser = require('body-parser');
const lusca = require('lusca');
const crypto = require('crypto');

// Mock config
jest.mock('../wikiless.config', () => ({ theme: 'auto', default_lang: 'en' }));

// Stub utils and inject global handlers
jest.mock('../src/utils.js', () => {
  return function() {
    return {
      handleWikiPage: jest.fn((req, res, prefix) => res.status(200).send(`HANDLED_${prefix}`)),
      proxyMedia:     jest.fn(async () => ({ success: true, path: 'DUMMY_PATH' })),
      isMediaCached:  jest.fn(async () => false),
      preferencesPage:jest.fn(() => '<html>PREFERENCES</html>'),
      customLogos:    jest.fn(() => false),
      wikilessLogo:   jest.fn(() => 'LOGO_PATH'),
      wikilessFavicon:jest.fn(() => 'FAVICON_PATH'),
    };
  };
});

// Load utils and mount routes
const utilsFactory = require('../src/utils.js');
const utils = utilsFactory();

const routes = require('../src/routes');
let app;
function testCsrfImpl() {
  const tokens = new Set();
  return {
    create() {
      const token = `csrf-${tokens.size}`;
      tokens.add(token);
      return {
        token,
        validate(req, value) {
          return tokens.has(value);
        },
      };
    },
  };
}

async function csrfRequest(path = '/preferences') {
  const res = await request(app).get(path);
  const token = res.text.match(/name="_csrf" value="([^"]+)"/)[1];
  return { token };
}

beforeEach(() => {
  jest.clearAllMocks();
  utils.handleWikiPage.mockImplementation((req, res, prefix) => res.status(200).send(`HANDLED_${prefix}`));
  utils.proxyMedia.mockImplementation(async () => ({ success: true, path: 'DUMMY_PATH' }));
  utils.isMediaCached.mockImplementation(async () => false);
  utils.preferencesPage.mockImplementation((req) => `<html>PREFERENCES<input type="hidden" name="_csrf" value="${req.csrfToken()}"></html>`);
  utils.customLogos.mockImplementation(() => false);
  utils.wikilessLogo.mockImplementation(() => 'LOGO_PATH');
  utils.wikilessFavicon.mockImplementation(() => 'FAVICON_PATH');
  app = express();
  app.use(cookieParser());
  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(lusca.csrf({ impl: testCsrfImpl() }));

  // Stub sendFile to avoid FS I/O
  app.use((req, res, next) => {
    res.sendFile = (filePath) => res.status(200).send(`SENDFILE:${filePath}`);
    res.download = (filePath, filename) => res.status(200).send(`DOWNLOAD:${filePath}:${filename}`);
    next();
  });

  routes(app, utils);

  app.use((err, req, res, next) => {
    if(err.statusCode === 403 && /^CSRF token/.test(err.message)) {
      return res.sendStatus(403);
    }
    return next(err);
  });
});

describe('Routes wiring', () => {
  it('request middleware applies query preference overrides as cookies', async () => {
    const res = await request(app).get('/preferences?theme=Dark&default_lang=FR');
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie'].join(' ')).toMatch(/theme=dark/);
    expect(res.headers['set-cookie'].join(' ')).toMatch(/default_lang=fr/);
    expect(utils.preferencesPage.mock.calls[0][0].cookies.theme).toBe('dark');
    expect(utils.preferencesPage.mock.calls[0][0].cookies.default_lang).toBe('fr');
  });

  it('query preference override cookies last a year', async () => {
    const res = await request(app).get('/preferences?theme=dark&default_lang=fr');
    for(const cookie of res.headers['set-cookie']) {
      expect(cookie).toMatch(/Max-Age=31536000;/);
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/SameSite=Lax/);
    }
  });

  it.each([
    'theme=a&theme=b',
    'default_lang=a&default_lang=b',
    'theme[x]=1&default_lang[y]=2',
    `theme=${'a'.repeat(65)}`,
  ])('ignores malformed preference override %s', async (query) => {
    const res = await request(app).get(`/preferences?${query}`);
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(utils.preferencesPage.mock.calls[0][0].cookies).toEqual({ theme: 'auto', default_lang: 'en' });
  });

  it('GET /about -> sendFile about.html', async () => {
    const res = await request(app).get('/about');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/SENDFILE:.*about\.html$/);
  });

  it('GET /w/load.php -> 404', async () => {
    const res = await request(app).get('/w/load.php');
    expect(res.status).toBe(404);
  });

  it('GET /static/favicon/wikipedia.ico -> sendFile favicon', async () => {
    const res = await request(app).get('/static/favicon/wikipedia.ico');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SENDFILE:FAVICON_PATH');
    expect(utils.wikilessFavicon).toHaveBeenCalled();
  });

  it('GET wikipedia logo paths -> sendFile logo', async () => {
    const res = await request(app).get('/static/images/project-logos/enwiki.png');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SENDFILE:LOGO_PATH');
    expect(utils.wikilessLogo).toHaveBeenCalled();
  });

  it('GET Wikimedia footer button -> sendFile bundled asset', async () => {
    const res = await request(app).get('/static/images/footer/wikimedia-button.svg');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/SENDFILE:.*wikimedia-button\.svg$/);
  });

  it('GET custom language copyright logo -> sendFile custom logo', async () => {
    utils.customLogos.mockReturnValueOnce('CUSTOM_LOGO_PATH');
    const res = await request(app).get('/static/images/mobile/copyright/wikipedia-wordmark-fr.svg');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SENDFILE:CUSTOM_LOGO_PATH');
    expect(utils.customLogos).toHaveBeenCalledWith(
      '/static/images/mobile/copyright/wikipedia-wordmark-fr.svg',
      'fr'
    );
  });

  it('GET English copyright wordmark -> sendFile custom logo', async () => {
    utils.customLogos.mockReturnValueOnce('EN_WORDMARK_PATH');
    const res = await request(app).get('/static/images/mobile/copyright/wikipedia-wordmark-en.svg');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SENDFILE:EN_WORDMARK_PATH');
    expect(utils.customLogos).toHaveBeenCalledWith(
      '/static/images/mobile/copyright/wikipedia-wordmark-en.svg',
      'en'
    );
  });

  it('GET /media/* proxies upload media', async () => {
    const res = await request(app).get('/media/wikipedia/commons/File.png');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SENDFILE:DUMMY_PATH');
    expect(utils.proxyMedia).toHaveBeenCalledWith(expect.any(Object));
  });

  it('GET /media/maps_wikimedia_org/* proxies map media', async () => {
    const res = await request(app).get('/media/maps_wikimedia_org/osm-intl/a/b.png');
    expect(res.status).toBe(200);
    expect(utils.proxyMedia).toHaveBeenCalledWith(expect.any(Object), 'maps.wikimedia.org');
  });

  it('GET /media/thumb_wikimedia_org/* proxies Wikimedia thumbnails', async () => {
    const res = await request(app).get('/media/thumb_wikimedia_org/wikipedia/commons/thumb/Foo.png');
    expect(res.status).toBe(200);
    expect(utils.proxyMedia).toHaveBeenCalledWith(expect.any(Object), 'thumb.wikimedia.org');
  });

  it('GET /media/api/rest_v1/media render/svg sets svg content type', async () => {
    const res = await request(app).get('/media/api/rest_v1/media/render/svg/Foo.svg');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/svg\+xml/);
    expect(utils.proxyMedia).toHaveBeenCalledWith(expect.any(Object), 'wikimedia.org/api/rest_v1/media');
  });

  it('GET /media/* rate limits uncached media only', async () => {
    const statuses = async (path) => {
      const seen = new Set();
      for(let i = 0; i < 125; i++) {
        seen.add((await request(app).get(path)).status);
      }
      return [...seen];
    };

    utils.isMediaCached.mockImplementation(async (req, domain) => domain === 'thumb.wikimedia.org');
    expect(await statuses('/media/thumb_wikimedia_org/wikipedia/commons/thumb/Foo.png')).toEqual([200]);
    expect(await statuses('/media/wikipedia/commons/Foo.png')).toEqual([200, 429]);
  });

  it('GET /media/* returns 502 when upstream fetching fails', async () => {
    utils.proxyMedia.mockResolvedValueOnce({ success: false, reason: 'SAVEFILE_ERROR' });
    const res = await request(app).get('/media/missing.png');
    expect(res.status).toBe(502);
  });

  it('GET /media/* preserves upstream rate limits', async () => {
    utils.proxyMedia.mockResolvedValueOnce({
      success: false,
      reason: 'INVALID_HTTP_RESPONSE: 429',
      statusCode: 429,
      retryAfter: 45,
    });
    const res = await request(app).get('/media/limited.png');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('45');
  });

  it('GET /media/* returns 404 for invalid media paths', async () => {
    utils.proxyMedia.mockResolvedValueOnce({ success: false, reason: 'INVALID_MEDIA_PATH' });
    const res = await request(app).get('/media/invalid.png');
    expect(res.status).toBe(404);
  });

  it('GET /media/* returns 500 for local cache filesystem failures', async () => {
    utils.proxyMedia.mockResolvedValueOnce({ success: false, reason: 'MKDIR_FAILED' });
    const res = await request(app).get('/media/file.png');
    expect(res.status).toBe(500);
  });

  it('GET /w/index.php forwards a multi-word search to Wikipedia search', async () => {
    const res = await request(app).get('/w/index.php?search=New+York&lang=de');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/w/');
    expect(utils.handleWikiPage).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ search: 'New York', lang: 'de' }) }),
      expect.anything(),
      '/w/'
    );
  });

  it('GET /w/index.php without search falls through to /w/:file', async () => {
    const res = await request(app).get('/w/index.php');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/w/');
  });

  it('POST /preferences -> set cookies + redirect', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/preferences?back=/xyz')
      .send(`theme=dark&default_lang=fr&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/xyz');
    const ck = res.headers['set-cookie'].join(' ');
    expect(ck).toMatch(/theme=dark/);
    expect(ck).toMatch(/default_lang=fr/);
  });

  it('POST /preferences stores the Auto theme as an empty cookie', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/preferences')
      .send(`theme=&default_lang=de&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    const ck = res.headers['set-cookie'].join(' ');
    expect(ck).toMatch(/theme=;/);
    expect(ck).toMatch(/default_lang=de;/);
  });

  it('POST /preferences ignores non-string preference values', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/preferences?back=/xyz')
      .send(`theme[]=a&theme[]=b&default_lang[k]=v&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/xyz');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('POST /preferences accepts encoded safe redirect paths', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/preferences?back=%2Fxyz')
      .send(`theme=dark&default_lang=fr&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/xyz');
  });

  it('POST /preferences preserves safe redirect query strings', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/preferences?back=%2Fwiki%2FFoo%3Flang%3Dfr%23History')
      .send(`theme=dark&default_lang=fr&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/wiki/Foo?lang=fr#History');
  });

  it('POST /preferences rejects unsafe redirect paths', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/preferences?back=//evil.test')
      .send(`theme=dark&default_lang=fr&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
  });

  it.each([
    'https://evil.test/phish',
    'https%3A%2F%2Fevil.test%2Fphish',
    '%2F%2Fevil.test',
    '%2F%5Cevil.test',
    'javascript:alert(1)',
  ])('POST /preferences rejects unsafe redirect target %s', async (back) => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post(`/preferences?back=${back}`)
      .send(`theme=dark&default_lang=fr&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
  });

  it('GET /preferences -> render preferences page', async () => {
    const res = await request(app).get('/preferences');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<html>PREFERENCES');
    expect(res.text).toContain('name="_csrf"');
    expect(utils.preferencesPage).toHaveBeenCalled();
  });

  it('GET /wiki/:page -> handleWikiPage', async () => {
    const res = await request(app).get('/wiki/SomePage');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/wiki/');
    expect(utils.handleWikiPage).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Object), '/wiki/'
    );
  });

  it('GET /wiki/:page/:sub_page -> handleWikiPage', async () => {
    const res = await request(app).get('/wiki/SomePage/SubPage');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/wiki/');
    expect(utils.handleWikiPage).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Object), '/wiki/'
    );
  });

  it('GET /wiki/:page with several slashes keeps the whole title', async () => {
    const res = await request(app).get('/wiki/Wikipedia:Manual_of_Style/Dates_and_numbers/Archive_1');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/wiki/');
    expect(utils.handleWikiPage.mock.calls[0][0].params).toMatchObject({
      page: 'Wikipedia:Manual_of_Style',
      sub_page: 'Dates_and_numbers/Archive_1',
    });
  });

  it('GET /wiki/File:* redirects to the commons media path', async () => {
    const fileName = 'Example:One.jpg';
    const hash = crypto.createHash('md5').update(fileName, 'utf8').digest('hex');
    const res = await request(app).get(`/wiki/File:${fileName}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `/media/wikipedia/commons/${hash[0]}/${hash.slice(0, 2)}/Example%3AOne.jpg`
    );
  });

  it('GET /wiki/Special:Map/* -> handleWikiPage with map prefix', async () => {
    const res = await request(app).get('/wiki/Special:Map/4/1/2');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/wiki/Map');
    expect(utils.handleWikiPage).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Object), '/wiki/Map'
    );
    expect(utils.handleWikiPage.mock.calls[0][0].params[0]).toBe('4/1/2');
  });

  it('GET /api/rest_v1/page/pdf/:page downloads proxied PDF', async () => {
    const res = await request(app).get('/api/rest_v1/page/pdf/Foo');
    expect(res.status).toBe(200);
    expect(res.text).toBe('DOWNLOAD:DUMMY_PATH:Foo.pdf');
    expect(utils.proxyMedia).toHaveBeenCalledWith(expect.any(Object), '/api/rest_v1/page/pdf');
  });

  it('GET /api/rest_v1/page/pdf/:page returns 502 when proxy fetching fails', async () => {
    utils.proxyMedia.mockResolvedValueOnce({ success: false, reason: 'SAVEFILE_ERROR' });
    const res = await request(app).get('/api/rest_v1/page/pdf/Foo');
    expect(res.status).toBe(502);
  });

  it('GET /zh* redirects Chinese variants to wiki pages', async () => {
    const res = await request(app).get('/zh-min-nan/Foo');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/wiki/Foo?lang=zh-min-nan');
  });

  it.each([
    ['/zh-tw/Foo', '/wiki/Foo?lang=zh&variant=zh-tw'],
    ['/zh-TW/AC/DC', '/wiki/AC/DC?lang=zh&variant=zh-tw'],
    ['/zh/%E6%B0%B4', '/wiki/%E6%B0%B4?lang=zh'],
    ['/zh-cn', '/?lang=zh&variant=zh-cn'],
    ['/zh-hans/', '/?lang=zh&variant=zh-hans'],
  ])('GET %s redirects to the zh edition as %s', async (path, location) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(location);
  });

  it('GET /zh* does not capture unrelated paths', async () => {
    const res = await request(app).get('/zhongguo');
    expect(res.status).toBe(404);
  });

  it('GET / -> handleWikiPage with root prefix', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/');
    expect(utils.handleWikiPage).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Object), '/'
    );
  });

  it('POST DownloadAsPdf without page redirects home', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/wiki/Special:DownloadAsPdf')
      .send(`_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
  });

  it('POST DownloadAsPdf redirects to the PDF workflow', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/wiki/Special:DownloadAsPdf')
      .send(`page=Foo&lang=fr&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/w/index.php?title=Special%3ADownloadAsPdf&page=Foo&action=redirect-to-electron&lang=fr');
  });

  it('POST DownloadAsPdf encodes the page and language parameters', async () => {
    const csrf = await csrfRequest();
    const res = await request(app)
      .post('/wiki/Special:DownloadAsPdf')
      .send(`page=${encodeURIComponent('AT&T&action=raw')}&lang=${encodeURIComponent('fr&useskin=x')}&_csrf=${csrf.token}`);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location, 'https://wikiless.local');
    expect(location.pathname).toBe('/w/index.php');
    expect([...location.searchParams]).toEqual([
      ['title', 'Special:DownloadAsPdf'],
      ['page', 'AT&T&action=raw'],
      ['action', 'redirect-to-electron'],
      ['lang', 'fr&useskin=x'],
    ]);
  });

  it('GET /w/:file -> handleWikiPage with /w/', async () => {
    const res = await request(app).get('/w/file.png');
    expect(res.status).toBe(200);
    expect(res.text).toBe('HANDLED_/w/');
    expect(utils.handleWikiPage).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Object), '/w/'
    );
  });
});
