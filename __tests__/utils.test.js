jest.mock('../wikiless.config', () => ({
  default_lang: 'en',
  wikimedia_useragent: 'test-agent',
  domain: 'test.example.org',
  http_proxy: '',
  no_proxy: '',
  setexs: { wikipage: 3600 },
}));

jest.mock('http-proxy-agent', () => ({
  HttpProxyAgent: jest.fn(function HttpProxyAgent(proxy) {
    this.proxy = proxy;
  }),
}));

jest.mock('https-proxy-agent', () => ({
  HttpsProxyAgent: jest.fn(function HttpsProxyAgent(proxy) {
    this.proxy = proxy;
  }),
}));

const fs = require('fs').promises;
const path = require('path');
const { Readable } = require('stream');
const config = require('../wikiless.config');
const Utils = require('../src/utils.js');

describe('Utils factory', () => {
  let fakeRedis, mockGotStream, utils;

  beforeEach(() => {
    mockGotStream = jest.fn(() => Readable.from(['image-bytes']));
    fakeRedis = {
      get:    jest.fn().mockResolvedValue(null),
      setEx:  jest.fn().mockResolvedValue('OK'),
      isOpen: false,
      connect: jest.fn().mockResolvedValue(),
    };
    utils = new Utils(fakeRedis, { stream: (...args) => mockGotStream(...args) });
    config.http_proxy = '';
    config.no_proxy = '';
    global.protocol = 'https://';
  });

  afterEach(async () => {
    await fs.rm(path.join(__dirname, '../media/__test__'), { recursive: true, force: true });
    await fs.rm(path.join(__dirname, '../media/maps_wikimedia_org/__test__'), { recursive: true, force: true });
    await fs.rm(path.join(__dirname, '../media/thumb_wikimedia_org/__test__'), { recursive: true, force: true });
    await fs.rm(path.join(__dirname, '../media/api/fr/api/rest_v1/page/pdf/Foo'), { force: true });
  });

  function createResponse() {
    return {
      redirect: jest.fn(),
      send: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn(function(code) {
        this.statusCode = code;
        return this;
      }),
    };
  }

  test('the factory does not leak helpers onto the global object when called without new', () => {
    const plain = Utils(fakeRedis);

    expect(plain).not.toBe(globalThis);
    expect(plain.validLang('en')).toBe(true);
    expect(globalThis.validLang).toBeUndefined();
    expect(globalThis.download).toBeUndefined();
  });

  test('download(): missing URL returns proper error', async () => {
    const result = await utils.download('');
    expect(result).toEqual({ success: false, reason: 'MISSING_URL' });
  });

  test.each([
    'http://en.wikipedia.org/wiki/Foo',
    'https://example.org/wiki/Foo',
    'https://not-a-lang.wikipedia.org/wiki/Foo',
    'https://en.wikipedia.org.evil.test/wiki/Foo',
    'https://en.wikipedia.org/api/rest_v1/page/pdf/Foo',
    'not a url',
  ])('download() rejects non-Wikipedia page URL %s before fetching', async (downloadUrl) => {
    const gotClient = jest.fn(async () => ({ body: '<html></html>' }));
    utils = new Utils(fakeRedis, gotClient);

    const result = await utils.download(downloadUrl);

    expect(result).toEqual({ success: false, reason: 'INVALID_URL' });
    expect(gotClient).not.toHaveBeenCalled();
    expect(fakeRedis.connect).not.toHaveBeenCalled();
  });

  test('download() uses configured outbound HTTP proxy', async () => {
    config.http_proxy = 'http://proxy.example:3128';
    const gotClient = jest.fn(async () => ({ body: '<html></html>' }));
    utils = new Utils(fakeRedis, gotClient);

    const result = await utils.download('https://en.wikipedia.org/wiki/Foo');

    expect(result.success).toBe(true);
    expect(gotClient).toHaveBeenCalledWith(
      'https://en.wikipedia.org/wiki/Foo?useskin=vector',
      expect.objectContaining({
        agent: expect.objectContaining({
          http: expect.any(Object),
          https: expect.any(Object),
        }),
      })
    );
  });

  test('download() forwards encoded multi-word search parameters once', async () => {
    const gotClient = jest.fn(async () => ({ body: '<html></html>' }));
    utils = new Utils(fakeRedis, gotClient);

    const result = await utils.download(
      'https://en.wikipedia.org/w/index.php',
      'title=Special%3ASearch&search=New+York'
    );

    expect(result.success).toBe(true);
    expect(gotClient).toHaveBeenCalledWith(
      'https://en.wikipedia.org/w/index.php?title=Special%3ASearch&search=New+York&useskin=vector',
      expect.any(Object)
    );
  });

  test('download() uses a versioned processed-page cache key', async () => {
    fakeRedis.get.mockResolvedValueOnce('<html>cached</html>');
    const gotClient = jest.fn();
    utils = new Utils(fakeRedis, gotClient);

    const result = await utils.download('https://de.wikipedia.org/wiki/Foo');

    const cacheKey = 'wikiless:page:v3:https://de.wikipedia.org/wiki/Foo?useskin=vector';
    expect(fakeRedis.get).toHaveBeenCalledWith(cacheKey);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      processed: true,
      cacheKey,
    }));
    expect(gotClient).not.toHaveBeenCalled();
  });

  test('download() does not retry upstream requests independently', async () => {
    const gotClient = jest.fn(async () => ({ body: '<html></html>' }));
    utils = new Utils(fakeRedis, gotClient);

    await utils.download('https://en.wikipedia.org/wiki/Foo');

    expect(gotClient.mock.calls[0][1]).toEqual(expect.objectContaining({
      retry: { limit: 0 },
    }));
  });

  test('download() honors a shared Wikipedia Retry-After backoff', async () => {
    const error = new Error('rate limited');
    error.code = 'ERR_NON_2XX_3XX_RESPONSE';
    error.response = {
      statusCode: 429,
      headers: { 'retry-after': '60', 'content-type': 'text/html' },
    };
    const gotClient = jest.fn().mockRejectedValue(error);
    const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    utils = new Utils(fakeRedis, gotClient);

    await expect(utils.download('https://en.wikipedia.org/wiki/Foo')).resolves.toEqual({
      success: false,
      reason: 'INVALID_HTTP_RESPONSE: 429',
      url: undefined,
      statusCode: 429,
      retryAfter: 60,
    });
    await expect(utils.download('https://en.wikipedia.org/wiki/Bar')).resolves.toEqual({
      success: false,
      reason: 'INVALID_HTTP_RESPONSE: 429',
      statusCode: 429,
      retryAfter: 60,
    });
    expect(gotClient).toHaveBeenCalledTimes(1);
    logSpy.mockRestore();
  });

  test('download() hands "Download as PDF" redirects back instead of following them', async () => {
    const redirect = {
      statusCode: 302,
      url: 'https://fr.wikipedia.org/w/index.php?title=Special%3ADownloadAsPdf&page=Foo&action=redirect-to-electron&useskin=vector',
      headers: { location: '/api/rest_v1/page/pdf/Foo', 'content-type': 'text/html; charset=UTF-8' },
      body: '',
    };
    const gotClient = jest.fn(async () => redirect);
    utils = new Utils(fakeRedis, gotClient);

    const result = await utils.download(
      'https://fr.wikipedia.org/w/index.php',
      'title=Special%3ADownloadAsPdf&page=Foo&action=redirect-to-electron'
    );

    expect(result).toEqual({
      success: false,
      reason: 'REDIRECT',
      url: 'https://fr.wikipedia.org/api/rest_v1/page/pdf/Foo',
    });

    const { followRedirect } = gotClient.mock.calls[0][1];
    expect(followRedirect(redirect)).toBe(false);
    // Ordinary Wikipedia redirects such as title normalization are still followed.
    expect(followRedirect({
      statusCode: 301,
      url: 'https://fr.wikipedia.org/wiki/foo',
      headers: { location: 'https://fr.wikipedia.org/wiki/Foo' },
    })).toBe(true);
  });

  test.each([
    'text/x-wiki; charset=UTF-8',
    'application/json; charset=utf-8',
    'application/pdf',
    'text/javascript; charset=UTF-8',
  ])('download() refuses %s responses', async (contentType) => {
    const gotClient = jest.fn(async () => ({
      statusCode: 200,
      headers: { 'content-type': contentType },
      body: '<meta http-equiv="refresh" content="0;url=https://evil.test">',
    }));
    const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    utils = new Utils(fakeRedis, gotClient);

    const result = await utils.download('https://en.wikipedia.org/w/index.php', 'title=User:Evil&action=raw');

    expect(result).toEqual({ success: false, reason: 'UNSUPPORTED_CONTENT_TYPE', statusCode: 404 });
    logSpy.mockRestore();
  });

  test('download() accepts rendered HTML pages', async () => {
    const gotClient = jest.fn(async () => ({
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=UTF-8' },
      body: '<html></html>',
    }));
    utils = new Utils(fakeRedis, gotClient);

    await expect(utils.download('https://en.wikipedia.org/wiki/Foo')).resolves.toEqual(expect.objectContaining({
      success: true,
      processed: false,
      html: '<html></html>',
    }));
  });

  test('download() honors NO_PROXY for matching hosts', async () => {
    config.http_proxy = 'http://proxy.example:3128';
    config.no_proxy = '.wikipedia.org';
    const gotClient = jest.fn(async () => ({ body: '<html></html>' }));
    utils = new Utils(fakeRedis, gotClient);

    await utils.download('https://en.wikipedia.org/wiki/Foo');

    expect(gotClient.mock.calls[0][1]).not.toHaveProperty('agent');
  });

  test('validHtml() recognizes real HTML', () => {
    expect(utils.validHtml('<div>hi</div>')).toBe(true);
    expect(utils.validHtml('')).toBe(false);
    expect(utils.validHtml(null)).toBe(false);
  });

  test('validLang() returns true/false or list', () => {
    expect(utils.validLang('en')).toBe(true);
    expect(utils.validLang('invalid')).toBe(false);
    expect(Array.isArray(utils.validLang('', true))).toBe(true);
  });

  test('mapToWikiSubdomain() preserves Wikimedia edition subdomains', () => {
    expect(utils.mapToWikiSubdomain()).toBe('en');
    expect(utils.mapToWikiSubdomain('ZH-MIN-NAN')).toBe('zh-min-nan');
    expect(utils.mapToWikiSubdomain('bat-smg')).toBe('bat-smg');
    expect(utils.mapToWikiSubdomain('cbk-zam')).toBe('cbk-zam');
  });

  test.each([
    'alt','ami','ann','anp','ban','bbc','bdr','bew','bh','blk','bol','btm','chy','dag','dga','dtp','fat','fon',
    'gpe','guc','gur','guw','iba','igl','isv','kai','kaj','kcg','kge','knc','kus','mad','mag','mdf','mni','mos',
    'nia','nr','nup','pcm','ppl','pwn','rki','rsk','sat','shi','syl','tay','tdd','tig','tly','tok','trv','zgh',
  ])('validLang() accepts current Wikipedia edition %s', (lang) => {
    expect(utils.validLang(lang)).toBe(true);
  });

  test('wikilessLogo() & wikilessFavicon() point into static/', () => {
    const logo    = utils.wikilessLogo();
    const favicon = utils.wikilessFavicon();
    expect(logo).toContain(path.join('static', 'wikiless-logo.png'));
    expect(favicon).toContain(path.join('static', 'wikiless-favicon.ico'));
  });

  test('getLang() picks query -> cookie -> default', () => {
    expect(utils.getLang()).toBe('en');
    expect(utils.getLang({ query: { lang: 'FR' }, cookies: {} })).toBe('fr');
    expect(utils.getLang({ cookies: { default_lang: 'de' } })).toBe('de');
    expect(utils.getLang({ query: { lang: 'not-real' }, cookies: { default_lang: 'fr' } })).toBe('en');
  });

  test('findLangCodeByDisplayName() and getLang() accept display names', () => {
    expect(utils.findLangCodeByDisplayName('English')).toBe('en');
    expect(utils.getLang({ query: { lang: 'English' }, cookies: {} })).toBe('en');
  });

  test('applyUserMods() injects the right stylesheet tag', () => {
    const html = '<head><meta></head><body/></body>';
    const light = utils.applyUserMods(html, 'white', 'en');
    expect(light).toContain(`href="/wikipedia_styles_light.css"`);

    const dark = utils.applyUserMods(html, 'dark', 'en');
    expect(dark).toContain(`wikipedia_styles_dark.css`);
  });

  test('applyUserMods() handles localized auto styles and mobile overrides', () => {
    const html = '<html><head></head><body></body></html>';
    const result = utils.applyUserMods(html, '', 'fr', true, '/wiki/Foo?lang=fr');
    expect(result).toContain('name="viewport"');
    expect(result).toContain('href="/styles_fr.css"');
    expect(result).toContain('class="is-mobile"');
    expect(result).toContain('data-wikiless-theme="auto"');
    expect(result).toContain('href="/mobile.css?v=4"');
    expect(result).toContain('class="wikiless-mobile-header"');
    expect(result).toContain('class="wikiless-mobile-mark" src="/static/favicon/wikipedia.ico"');
    expect(result).toContain('class="wikiless-mobile-search"');
    expect(result).toContain('href="https://fr.wikipedia.org/wiki/Foo" aria-label="View on Wikipedia"');
    expect(result).toContain('href="/?lang=fr"');
    expect(result).toContain('href="/about"');
    expect(result).toContain('href="/preferences?back=%2Fwiki%2FFoo%3Flang%3Dfr"');
  });

  test('applyUserMods() replaces Vector desktop viewport on mobile', () => {
    const html = '<html><head><meta content="width=1000" name="viewport"></head><body></body></html>';
    const result = utils.applyUserMods(html, 'white', 'en', true);

    expect(result).toContain('content="width=device-width, initial-scale=1, viewport-fit=cover"');
    expect(result).not.toContain('content="width=1000"');
    expect(result.match(/name="viewport"/g)).toHaveLength(1);
  });

  test('applyUserMods() preserves Wikipedia classes and does not duplicate the mobile header', () => {
    const html = '<html lang="en" class="client-nojs vector-feature-test"><head></head><body><header class="wikiless-mobile-header"></header></body></html>';
    const result = utils.applyUserMods(html, 'white', 'en', true, '//invalid.example');

    expect(result).toContain('data-wikiless-theme="light"');
    expect(result).toContain('class="client-nojs vector-feature-test is-mobile"');
    expect(result.match(/class="wikiless-mobile-header"/g)).toHaveLength(1);
    expect(result.match(/<html[^>]*\bclass=/g)).toHaveLength(1);
  });

  test.each([
    ['white', 'light'],
    ['dark', 'dark'],
    ['', 'auto'],
  ])('applyUserMods() exposes the %s preference to mobile CSS', (theme, mode) => {
    const result = utils.applyUserMods(
      '<html data-wikiless-theme="stale"><head></head><body></body></html>',
      theme,
      'en',
      true
    );

    expect(result).toContain(`data-wikiless-theme="${mode}"`);
    expect(result.match(/data-wikiless-theme=/g)).toHaveLength(1);
  });

  test.each([
    [{ 'sec-ch-ua-mobile': '?1', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)' }, true],
    [{ 'sec-ch-ua-mobile': '?0', 'user-agent': 'Mozilla/5.0 (Linux; Android 16) Mobile' }, false],
    [{ 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile Safari/604.1' }, true],
    [{ 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Mobile/15E148 Safari/604.1' }, false],
    [{ 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/143.0' }, false],
    [{ 'x-wikiless-device': 'mobile', 'sec-ch-ua-mobile': '?0' }, true],
  ])('isMobileRequest() honors browser and proxy device preferences %#', (headers, expected) => {
    expect(utils.isMobileRequest({ headers })).toBe(expected);
  });

  test('processHtml() strips scripts, iframes, and event handlers', async () => {
    const result = await utils.processHtml(
      {
        url: 'https://en.wikipedia.org/wiki/Foo?useskin=vector',
        html: '<html><head></head><body><a href="/wiki/Foo" onClick="evil()">Foo</a><div onload="evil()"></div><script>bad()</script><iframe></iframe></body></html>',
      },
      'https://en.wikipedia.org/wiki/Foo',
      '',
      'en'
    );

    expect(result.success).toBe(true);
    expect(result.html).not.toContain('onClick');
    expect(result.html).not.toContain('onload');
    expect(result.html).not.toContain('<script>');
    expect(result.html).not.toContain('<iframe>');
    expect(result.html).toContain('href="/wiki/Foo?lang=en"');
  });

  test('processHtml() rewrites navigation, forms, language links, and media URLs', async () => {
    const result = await utils.processHtml(
      {
        url: 'https://en.wikipedia.org/wiki/Foo?useskin=vector',
        html: [
          '<html><head></head><body>',
          '<nav id="p-personal"><ul class="vector-menu-content-list"><li>old</li></ul></nav>',
          '<form action="/w/index.php"></form>',
          '<div id="p-wikibase-otherprojects"></div>',
          '<div id="p-lang"><span class="interlanguage-link"><a href="https://fr.wikipedia.org/wiki/Foo">French</a></span></div>',
          '<a href="https://en.wikipedia.org/wiki/Bar?oldid=2#History">Bar</a>',
          '<map><area href="https://en.wikipedia.org/wiki/Baz"></map>',
          '<img src="//upload.wikimedia.org/wikipedia/commons/Foo.png">',
          '<img src="https://thumb.wikimedia.org/wikipedia/commons/thumb/8/87/Foo.svg/40px-Foo.svg.png?utm_source=en.wikipedia.org&amp;utm_campaign=parser&amp;utm_content=thumbnail">',
          '<img src="https://maps.wikimedia.org/map.png">',
          '<a href="https://www.wikidata.org/wiki/Q1">Q1</a>',
          '</body></html>',
        ].join(''),
      },
      'https://en.wikipedia.org/wiki/Foo',
      'oldid=1',
      'en',
      {},
      'csrf-token'
    );

    expect(result.success).toBe(true);
    expect(result.html).toContain('<a href="https://en.wikipedia.org/wiki/Foo?oldid=1">View on Wikipedia</a>');
    expect(result.html).toContain('<a href="/about">About</a>');
    expect(result.html).toContain('<a href="/preferences?back=%2Fwiki%2FFoo%3Foldid%3D1">Preferences</a>');
    expect(result.html).toContain('<input type="hidden" name="_csrf" value="csrf-token">');
    expect(result.html).toContain('<input type="hidden" name="lang" value="en">');
    expect(result.html).not.toContain('p-wikibase-otherprojects');
    expect(result.html).toContain('href="/wiki/Foo?lang=fr"');
    expect(result.html).toContain('href="/wiki/Bar?oldid=2&lang=en#History"');
    expect(result.html).toContain('href="/wiki/Baz?lang=en"');
    expect(result.html).toContain('src="/media/wikipedia/commons/Foo.png"');
    expect(result.html).toContain('src="/media/thumb_wikimedia_org/wikipedia/commons/thumb/8/87/Foo.svg/40px-Foo.svg.png?utm_source=en.wikipedia.org&amp;utm_campaign=parser&amp;utm_content=thumbnail"');
    expect(result.html).toContain('src="/media/maps_wikimedia_org/map.png"');
    expect(result.html).toContain('href="/wiki/Q1"');
  });

  test('processHtml() reports invalid HTML and Redis write failures', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    expect(await utils.processHtml({ html: '' }, 'https://en.wikipedia.org/wiki/Foo', '', 'en'))
      .toEqual({ success: false, reason: 'INVALID_HTML' });

    fakeRedis.setEx.mockRejectedValueOnce(new Error('nope'));
    expect(await utils.processHtml(
      { url: 'https://en.wikipedia.org/wiki/Foo?useskin=vector', html: '<html><head></head><body></body></html>' },
      'https://en.wikipedia.org/wiki/Foo',
      '',
      'en'
    )).toEqual({ success: false, reason: 'SERVER_ERROR_REDIS_SET' });
    logSpy.mockRestore();
  });

  test('proxyMedia() builds upstream URLs for supported media routes', async () => {
    utils.saveFile = jest.fn(async (url, filePath) => ({ success: true, path: `SAVED:${filePath}:${url.href}` }));

    await expect(utils.proxyMedia({
      url: '/media/wikipedia/commons/Foo.png',
      query: { width: '100' },
      cookies: {},
      params: {},
    })).resolves.toEqual({
      success: true,
      path: 'SAVED:/wikipedia/commons/Foo.png:https://upload.wikimedia.org/wikipedia/commons/Foo.png?width=100',
    });

    await utils.proxyMedia({
      url: '/media/maps_wikimedia_org/img/osm-intl,10,a,a,270x200@2x.png?lang=en&domain=en.wikipedia.org&title=Wedding_of_Prince_William_and_Catherine_Middleton&revid=1355840665',
      query: {
        lang: 'en',
        domain: 'en.wikipedia.org',
        title: 'Wedding_of_Prince_William_and_Catherine_Middleton',
        revid: '1355840665',
      },
      cookies: {},
      params: {},
    }, 'maps.wikimedia.org');

    await utils.proxyMedia({
      url: '/media/thumb_wikimedia_org/wikipedia/commons/thumb/8/87/Gnome-mime-sound-openclipart.svg/40px-Gnome-mime-sound-openclipart.svg.png?utm_source=en.wikipedia.org&utm_campaign=parser&utm_content=thumbnail',
      query: {
        utm_source: 'en.wikipedia.org',
        utm_campaign: 'parser',
        utm_content: 'thumbnail',
      },
      cookies: {},
      params: {},
    }, 'thumb.wikimedia.org');

    await utils.proxyMedia({
      url: '/media/api/rest_v1/media/math/render/svg/abc',
      query: {},
      cookies: {},
      params: {},
    }, 'wikimedia.org/api/rest_v1/media');

    await utils.proxyMedia({
      url: '/api/rest_v1/page/pdf/Foo',
      query: { lang: 'fr' },
      cookies: { default_lang: 'de' },
      params: { page: 'Foo' },
    }, '/api/rest_v1/page/pdf');

    expect(utils.saveFile.mock.calls[1][0].href).toBe('https://maps.wikimedia.org/img/osm-intl,10,a,a,270x200@2x.png?lang=en&domain=en.wikipedia.org&title=Wedding_of_Prince_William_and_Catherine_Middleton&revid=1355840665');
    expect(utils.saveFile.mock.calls[2][0].href).toBe('https://thumb.wikimedia.org/wikipedia/commons/thumb/8/87/Gnome-mime-sound-openclipart.svg/40px-Gnome-mime-sound-openclipart.svg.png');
    expect(utils.saveFile.mock.calls[2][1]).toBe('/wikipedia/commons/thumb/8/87/Gnome-mime-sound-openclipart.svg/40px-Gnome-mime-sound-openclipart.svg.png');
    expect(utils.saveFile.mock.calls[2][2]).toEqual(expect.objectContaining({ url: expect.stringContaining('/media/thumb_wikimedia_org/') }));
    expect(utils.saveFile.mock.calls[1][1]).toBe('/img/osm-intl,10,a,a,270x200@2x.png');
    expect(utils.saveFile.mock.calls[1][2]).toEqual(expect.objectContaining({ url: expect.stringContaining('/media/maps_wikimedia_org/') }));
    expect(utils.saveFile.mock.calls[3][0].href).toBe('https://wikimedia.org/api/rest_v1/media/math/render/svg/abc');
    expect(utils.saveFile.mock.calls[3][1]).toBe('/rest_v1/media/math/render/svg/abc');
    expect(utils.saveFile.mock.calls[3][2]).toEqual(expect.objectContaining({ url: '/media/api/rest_v1/media/math/render/svg/abc' }));
    expect(utils.saveFile.mock.calls[4][0].href).toBe('https://fr.wikipedia.org/api/rest_v1/page/pdf/Foo');
    expect(utils.saveFile.mock.calls[4][1]).toBe('/api/fr/api/rest_v1/page/pdf/Foo');
    expect(utils.saveFile.mock.calls[4][2]).toEqual(expect.objectContaining({ url: '/api/rest_v1/page/pdf/Foo' }));
  });

  test.each(['#', 'en x', 'evil.test/', ['fr', 'de']])('proxyMedia() never builds a PDF host from invalid language %j', async (lang) => {
    utils.saveFile = jest.fn(async () => ({ success: true, path: 'SAVED' }));

    await utils.proxyMedia({
      url: '/api/rest_v1/page/pdf/Foo',
      query: { lang },
      cookies: {},
      params: { page: 'Foo' },
    }, '/api/rest_v1/page/pdf');

    expect(utils.saveFile.mock.calls[0][0].href).toBe('https://en.wikipedia.org/api/rest_v1/page/pdf/Foo');
  });

  test('proxyMedia() preserves encoded Wikimedia thumbnail paths', async () => {
    utils.saveFile = jest.fn(async (url, filePath) => ({ success: true, path: `SAVED:${filePath}:${url.href}` }));
    const encodedPath = '/media/wikipedia/commons/thumb/9/9e/Santa_Mar%C3%ADa_Catedral_-_Chiclayo.jpg/500px-Santa_Mar%C3%ADa_Catedral_-_Chiclayo.jpg';

    await utils.proxyMedia({
      url: encodedPath,
      query: {},
      cookies: {},
      params: {},
    });

    expect(utils.saveFile).toHaveBeenCalledWith(
      new URL('https://upload.wikimedia.org/wikipedia/commons/thumb/9/9e/Santa_Mar%C3%ADa_Catedral_-_Chiclayo.jpg/500px-Santa_Mar%C3%ADa_Catedral_-_Chiclayo.jpg'),
      '/wikipedia/commons/thumb/9/9e/Santa_María_Catedral_-_Chiclayo.jpg/500px-Santa_María_Catedral_-_Chiclayo.jpg',
      expect.objectContaining({ url: encodedPath }),
      {}
    );
  });

  test('proxyMedia() forwards save failures', async () => {
    utils.saveFile = jest.fn(async () => ({ success: false, reason: 'SAVEFILE_ERROR' }));
    await expect(utils.proxyMedia({
      url: '/media/missing.png',
      query: {},
      cookies: {},
      params: {},
    })).resolves.toEqual({ success: false, reason: 'SAVEFILE_ERROR' });
  });

  test('validMediaUrl() only accepts expected Wikimedia media hosts', () => {
    expect(utils.validMediaUrl(new URL('https://upload.wikimedia.org/wikipedia/commons/Foo.png'))).toBe(true);
    expect(utils.validMediaUrl(new URL('https://thumb.wikimedia.org/wikipedia/commons/thumb/Foo.png'))).toBe(true);
    expect(utils.validMediaUrl(new URL('https://maps.wikimedia.org/osm-intl/Foo.png'))).toBe(true);
    expect(utils.validMediaUrl(new URL('https://wikimedia.org/api/rest_v1/media/Foo'))).toBe(true);
    expect(utils.validMediaUrl(new URL('https://fr.wikipedia.org/api/rest_v1/page/pdf/Foo'))).toBe(true);
    expect(utils.validMediaUrl(new URL('http://upload.wikimedia.org/wikipedia/commons/Foo.png'))).toBe(false);
    expect(utils.validMediaUrl(new URL('https://example.org/wikipedia/commons/Foo.png'))).toBe(false);
    expect(utils.validMediaUrl(new URL('https://not-a-lang.wikipedia.org/api/rest_v1/page/pdf/Foo'))).toBe(false);
  });

  test('saveFile() retries and replaces zero-byte cached media files', async () => {
    const filePath = '/__test__/Santa_Mar%C3%ADa_Catedral.jpg';
    const savedPath = path.join(__dirname, '../media/__test__/Santa_María_Catedral.jpg');
    await fs.mkdir(path.dirname(savedPath), { recursive: true });
    await fs.writeFile(savedPath, '');

    const result = await utils.saveFile(
      new URL('https://upload.wikimedia.org/__test__/Santa_Mar%C3%ADa_Catedral.jpg'),
      filePath
    );

    expect(result).toEqual({ success: true, path: savedPath });
    expect(mockGotStream).toHaveBeenCalledWith(
      'https://upload.wikimedia.org/__test__/Santa_Mar%C3%ADa_Catedral.jpg',
      {
        headers: {
          'User-Agent': 'test-agent',
          Referer: 'https://en.wikipedia.org/',
          Origin: 'https://en.wikipedia.org',
        },
      }
    );
    await expect(fs.readFile(savedPath, 'utf8')).resolves.toBe('image-bytes');
    await expect(fs.stat(`${savedPath}.download`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('isMediaCached() checks the cache without contacting Wikimedia', async () => {
    const req = { url: '/media/__test__/Cached.png', query: {}, cookies: {}, params: {} };

    await expect(utils.isMediaCached(req)).resolves.toBe(false);
    expect(mockGotStream).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(__dirname, '../media/__test__'))).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(utils.proxyMedia(req)).resolves.toMatchObject({ success: true });
    await expect(utils.isMediaCached(req)).resolves.toBe(true);
    expect(mockGotStream).toHaveBeenCalledTimes(1);
  });

  test('saveFile() shares one download between concurrent requests for a file', async () => {
    const url = new URL('https://upload.wikimedia.org/__test__/Concurrent.png');
    const savedPath = path.join(__dirname, '../media/__test__/Concurrent.png');

    const results = await Promise.all([
      utils.saveFile(url, '/__test__/Concurrent.png'),
      utils.saveFile(url, '/__test__/Concurrent.png'),
      utils.saveFile(url, '/__test__/Concurrent.png'),
    ]);

    expect(results).toEqual(Array(3).fill({ success: true, path: savedPath }));
    expect(mockGotStream).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(savedPath, 'utf8')).resolves.toBe('image-bytes');
  });

  test('saveFile() streams from generated allow-listed upstream URLs', async () => {
    const pdfPath = '/api/fr/api/rest_v1/page/pdf/Foo';
    await fs.rm(path.join(__dirname, '../media/api/fr/api/rest_v1/page/pdf/Foo'), { force: true });
    await utils.saveFile(
      new URL('https://fr.wikipedia.org/api/rest_v1/page/pdf/Foo'),
      pdfPath
    );

    expect(mockGotStream).toHaveBeenCalledWith(
      'https://fr.wikipedia.org/api/rest_v1/page/pdf/Foo',
      {
        headers: {
          'User-Agent': 'test-agent',
          Referer: 'https://fr.wikipedia.org/wiki/Foo',
          Origin: 'https://fr.wikipedia.org',
        },
      }
    );
  });

  test('saveFile() uses configured outbound HTTP proxy for media requests', async () => {
    config.http_proxy = 'http://proxy.example:3128';
    await utils.saveFile(
      new URL('https://upload.wikimedia.org/__test__/proxied.jpg'),
      '/__test__/proxied.jpg'
    );

    expect(mockGotStream).toHaveBeenCalledWith(
      'https://upload.wikimedia.org/__test__/proxied.jpg',
      expect.objectContaining({
        agent: expect.objectContaining({
          http: expect.any(Object),
          https: expect.any(Object),
        }),
      })
    );
  });

  test('saveFile() maps a Wikiless page referer back to Wikipedia for media requests', async () => {
    await utils.saveFile(
      new URL('https://upload.wikimedia.org/__test__/from-page.jpg'),
      '/__test__/from-page.jpg',
      {
        url: '/media/__test__/from-page.jpg',
        query: {},
        cookies: {},
        headers: {
          referer: 'https://test.example.org/wiki/École?lang=fr&oldid=123',
        },
      }
    );

    expect(mockGotStream).toHaveBeenCalledWith(
      'https://upload.wikimedia.org/__test__/from-page.jpg',
      {
        headers: {
          'User-Agent': 'test-agent',
          Referer: 'https://fr.wikipedia.org/wiki/%C3%89cole?oldid=123',
          Origin: 'https://fr.wikipedia.org',
        },
      }
    );
  });

  test('saveFile() preserves map query parameters and sends Wikimedia context headers', async () => {
    const result = await utils.saveFile(
      new URL('https://maps.wikimedia.org/__test__/osm-intl,10,a,a,270x200@2x.png?lang=en&domain=en.wikipedia.org&title=Wedding_of_Prince_William_and_Catherine_Middleton&revid=1355840665'),
      '/__test__/osm-intl,10,a,a,270x200@2x.png'
    );

    expect(mockGotStream).toHaveBeenCalledWith(
      'https://maps.wikimedia.org/__test__/osm-intl,10,a,a,270x200@2x.png?lang=en&domain=en.wikipedia.org&title=Wedding_of_Prince_William_and_Catherine_Middleton&revid=1355840665',
      {
        headers: {
          'User-Agent': 'test-agent',
          Referer: 'https://en.wikipedia.org/wiki/Wedding_of_Prince_William_and_Catherine_Middleton?oldid=1355840665',
          Origin: 'https://en.wikipedia.org',
        },
      }
    );
    expect(result.success).toBe(true);
    expect(result.path).toMatch(/media\/maps_wikimedia_org\/__test__\/osm-intl,10,a,a,270x200@2x\.[0-9a-f]{16}\.png$/);
  });

  test('saveFile() preserves the Wikimedia thumbnail host and uses its own cache root', async () => {
    const result = await utils.saveFile(
      new URL('https://thumb.wikimedia.org/__test__/thumbnail.png'),
      '/__test__/thumbnail.png'
    );

    expect(mockGotStream).toHaveBeenCalledWith(
      'https://thumb.wikimedia.org/__test__/thumbnail.png',
      expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': 'test-agent' }),
      })
    );
    expect(result.success).toBe(true);
    expect(result.path).toMatch(/media\/thumb_wikimedia_org\/__test__\/thumbnail\.png$/);
  });

  test('saveFile() rejects path traversal and malformed encoded paths', async () => {
    await expect(utils.saveFile(
      new URL('https://upload.wikimedia.org/wikipedia/commons/Foo.png'),
      '/../wikiless.config'
    )).resolves.toEqual({ success: false, reason: 'INVALID_MEDIA_PATH' });

    await expect(utils.saveFile(
      new URL('https://upload.wikimedia.org/wikipedia/commons/Foo.png'),
      '/%E0%A4%A'
    )).resolves.toEqual({ success: false, reason: 'INVALID_MEDIA_PATH' });

    expect(mockGotStream).not.toHaveBeenCalled();
  });

  test('saveFile() rejects unexpected upstream media hosts before streaming', async () => {
    await expect(utils.saveFile(
      new URL('https://example.org/wikipedia/commons/Foo.png'),
      '/wikipedia/commons/Foo.png'
    )).resolves.toEqual({ success: false, reason: 'INVALID_MEDIA_URL' });

    expect(mockGotStream).not.toHaveBeenCalled();
  });

  test('saveFile() removes incomplete temp files when downloads fail', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockGotStream = jest.fn(() => {
      const stream = new Readable({
        read() {
          this.destroy(new Error('download failed'));
        },
      });
      return stream;
    });
    const filePath = '/__test__/broken.jpg';
    const savedPath = path.join(__dirname, '../media/__test__/broken.jpg');

    await expect(utils.saveFile(
      new URL('https://upload.wikimedia.org/__test__/broken.jpg'),
      filePath
    )).resolves.toEqual({ success: false, reason: 'SAVEFILE_ERROR' });

    await expect(fs.stat(savedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(`${savedPath}.download`)).rejects.toMatchObject({ code: 'ENOENT' });
    logSpy.mockRestore();
  });

  test('saveFile() preserves upstream media rate limits and starts shared backoff', async () => {
    const error = new Error('rate limited');
    error.code = 'ERR_NON_2XX_3XX_RESPONSE';
    error.response = { statusCode: 429, headers: { 'retry-after': '60' } };
    mockGotStream = jest.fn(() => {
      const failingStream = new Readable({ read() {} });
      process.nextTick(() => failingStream.destroy(error));
      return failingStream;
    });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    await expect(utils.saveFile(
      new URL('https://upload.wikimedia.org/__test__/limited.jpg'),
      '/__test__/limited.jpg'
    )).resolves.toEqual({
      success: false,
      reason: 'INVALID_HTTP_RESPONSE: 429',
      statusCode: 429,
      retryAfter: 60,
    });
    await expect(utils.saveFile(
      new URL('https://upload.wikimedia.org/__test__/backoff.jpg'),
      '/__test__/backoff.jpg'
    )).resolves.toEqual({
      success: false,
      reason: 'INVALID_HTTP_RESPONSE: 429',
      statusCode: 429,
      retryAfter: 60,
    });
    expect(mockGotStream).toHaveBeenCalledTimes(1);
    logSpy.mockRestore();
  });

  test('customLogos() returns localized logo paths only for valid languages', () => {
    expect(utils.customLogos('/static/images/mobile/copyright/wikipedia-wordmark-fr.svg', 'fr'))
      .toContain(path.join('static', 'fr', 'wikipedia-wordmark-fr.svg'));
    expect(utils.customLogos('/static/images/mobile/copyright/wikipedia-wordmark-nope.svg', 'nope')).toBe(false);
  });

  test('handleWikiPage() sends cached processed HTML with user mods', async () => {
    const req = {
      originalUrl: '/wiki/Foo?lang=fr&oldid=1',
      query: { lang: 'fr', oldid: '1' },
      cookies: { theme: 'dark' },
      headers: { 'user-agent': 'iPhone' },
      params: { page: 'Foo' },
    };
    const res = createResponse();
    utils.download = jest.fn(async () => ({ success: true, processed: true, html: '<html></html>' }));
    utils.applyUserMods = jest.fn(() => 'MODDED');

    await utils.handleWikiPage(req, res, '/wiki/');

    expect(utils.download).toHaveBeenCalledWith('https://fr.wikipedia.org/wiki/Foo', 'oldid=1&useskin=vector');
    expect(utils.applyUserMods).toHaveBeenCalledWith('<html></html>', 'dark', 'fr', true, '/wiki/Foo?lang=fr&oldid=1');
    expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Sec-CH-UA-Mobile, User-Agent, X-Wikiless-Device, Cookie');
    expect(res.setHeader).toHaveBeenCalledWith('X-Wikiless-Device', 'mobile');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'public, max-age=0, s-maxage=3600');
    expect(res.send).toHaveBeenCalledWith('MODDED');
  });

  test('handleWikiPage() does not share-cache preference override responses', async () => {
    const req = {
      query: { lang: 'en', theme: 'dark' },
      cookies: { theme: 'dark' },
      headers: { 'sec-ch-ua-mobile': '?0' },
      params: { page: 'Foo' },
    };
    const res = createResponse();
    utils.download = jest.fn(async () => ({ success: true, processed: true, html: '<html></html>' }));

    await utils.handleWikiPage(req, res, '/wiki/');

    expect(res.setHeader).toHaveBeenCalledWith('X-Wikiless-Device', 'desktop');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  test('handleWikiPage() processes uncached HTML before sending it', async () => {
    const req = {
      query: { lang: 'en' },
      cookies: { theme: '' },
      headers: {},
      params: { file: 'index.php' },
    };
    const res = createResponse();
    utils.download = jest.fn(async () => ({ success: true, processed: false, html: '<html></html>' }));
    utils.processHtml = jest.fn(async () => ({ success: true, html: '<processed></processed>' }));
    utils.applyUserMods = jest.fn(() => 'PROCESSED_MODDED');

    await utils.handleWikiPage(req, res, '/w/');

    expect(utils.download).toHaveBeenCalledWith('https://en.wikipedia.org/w/index.php', 'useskin=vector');
    expect(utils.processHtml).toHaveBeenCalledWith(
      { success: true, processed: false, html: '<html></html>' },
      'https://en.wikipedia.org/w/index.php',
      'lang=en',
      'en',
      req.cookies,
      ''
    );
    expect(res.send).toHaveBeenCalledWith('PROCESSED_MODDED');
  });

  test('handleWikiPage() redirects recognized Wikipedia 404 responses', async () => {
    const req = { query: { lang: 'de' }, cookies: {}, headers: {}, params: { page: 'Foo' } };
    const res = createResponse();
    utils.download = jest.fn(async () => ({
      success: false,
      reason: 'REDIRECT',
      url: 'https://de.wikipedia.org/wiki/Bar',
    }));

    await utils.handleWikiPage(req, res, '/wiki/');

    expect(res.redirect).toHaveBeenCalledWith('/wiki/Bar?lang=de');
  });

  test('handleWikiPage() preserves upstream failures instead of reporting invalid HTML', async () => {
    const req = { query: { lang: 'en' }, cookies: {}, headers: {}, params: { page: 'Foo' } };
    const res = createResponse();
    utils.download = jest.fn(async () => ({
      success: false,
      reason: 'INVALID_HTTP_RESPONSE: 429',
      statusCode: 429,
      retryAfter: 45,
    }));
    utils.processHtml = jest.fn();

    await utils.handleWikiPage(req, res, '/wiki/');

    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '45');
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith('INVALID_HTTP_RESPONSE: 429');
    expect(utils.processHtml).not.toHaveBeenCalled();
  });

  test('handleWikiPage() redirects PDF and unknown redirects safely', async () => {
    const req = { query: { lang: 'fr' }, cookies: {}, headers: {}, params: { page: 'Foo' } };
    const res = createResponse();
    utils.download = jest.fn(async () => ({
      success: false,
      reason: 'REDIRECT',
      url: 'https://fr.wikipedia.org/api/rest_v1/page/pdf/Foo',
    }));
    await utils.handleWikiPage(req, res, '/wiki/');
    expect(res.redirect).toHaveBeenCalledWith('/api/rest_v1/page/pdf/Foo/?lang=fr');

    res.redirect.mockClear();
    utils.download.mockResolvedValueOnce({
      success: false,
      reason: 'REDIRECT',
      url: 'https://wikipedia.org/',
    });
    await utils.handleWikiPage(req, res, '/wiki/');
    expect(res.redirect).toHaveBeenCalledWith('/?lang=fr');
  });

  test('handleWikiPage() returns errors for invalid language and processing failures', async () => {
    const req = { query: {}, cookies: {}, headers: {}, params: { page: 'Foo' } };
    const res = createResponse();
    jest.spyOn(utils, 'getLang').mockReturnValueOnce('not-valid');
    await utils.handleWikiPage(req, res, '/wiki/');
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('invalid lang');

    const processFailRes = createResponse();
    utils.download = jest.fn(async () => ({ success: true, processed: false, html: '<html></html>' }));
    utils.processHtml = jest.fn(async () => ({ success: false, reason: 'INVALID_HTML' }));
    await utils.handleWikiPage(req, processFailRes, '/');
    expect(processFailRes.status).toHaveBeenCalledWith(500);
    expect(processFailRes.send).toHaveBeenCalledWith('INVALID_HTML');
  });

  test('processHtml() keeps the whole current path in the Preferences link', async () => {
    const result = await utils.processHtml(
      {
        url: 'https://en.wikipedia.org/w/index.php?title=Foo&action=history&useskin=vector',
        html: '<html><head></head><body><nav id="p-personal"><ul class="vector-menu-content-list"></ul></nav></body></html>',
      },
      'https://en.wikipedia.org/w/index.php',
      'title=Foo&action=history&lang=en',
      'en'
    );

    const href = result.html.match(/href="(\/preferences[^"]*)"/)[1];
    expect(new URL(href, 'https://wikiless.local').searchParams.get('back'))
      .toBe('/w/index.php?title=Foo&action=history&lang=en');
  });

  test('preferencesPage() encodes the back path in the form action', () => {
    const html = utils.preferencesPage({
      cookies: { default_lang: 'en', theme: 'dark' },
      query: { back: '/wiki/Foo?lang=en' },
      csrfToken: () => 'csrf-token',
    });

    expect(html).toContain('action="/preferences?back=%2Fwiki%2FFoo%3Flang%3Den"');
    expect(html).toContain('<input type="hidden" name="_csrf" value="csrf-token">');
  });
});
