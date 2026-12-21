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
    for(const key of ['instance_name', 'operator_name', 'services_url', 'donation_url', 'forum_url', 'instance_notice', 'about_file']) {
      delete config[key];
    }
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

    const cacheKey = 'wikiless:page:v6:Wikiless:https://de.wikipedia.org/wiki/Foo?useskin=vector';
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

  test.each([
    ['white', 'day'],
    ['dark', 'night'],
    ['', 'os'],
    [undefined, 'os'],
    ['unknown', 'os'],
  ])('applyUserMods() turns the %s theme into Wikipedia\'s %s class', (theme, mode) => {
    const html = '<!DOCTYPE html>\n<html lang="en" dir="ltr" class="client-nojs skin-theme-clientpref-os"><head></head><body><p>skin-theme-clientpref-os</p></body></html>';
    const result = utils.applyUserMods(html, theme);

    expect(result).toContain(`<html lang="en" dir="ltr" class="client-nojs skin-theme-clientpref-${mode}">`);
    // Text that merely mentions the class is content, not markup.
    expect(result).toContain('<p>skin-theme-clientpref-os</p>');
  });

  test.each([
    ['dracula-light', 'day'],
    ['dracula-dark', 'night'],
    ['dracula-auto', 'os'],
  ])('applyUserMods() applies Dracula with the %s preference', (theme, mode) => {
    const html = '<html class="client-nojs skin-theme-clientpref-os"><body>skin-theme-clientpref-os</body></html>';
    expect(utils.applyUserMods(html, theme)).toBe(
      `<html class="client-nojs skin-theme-clientpref-${mode} skin-theme-dracula"><body>skin-theme-clientpref-os</body></html>`
    );
  });

  // The parts of a Wikipedia page (legacy Vector skin) the shell is built from.
  function wikipediaPage({ lang = 'en', dir = 'ltr', content = '<p>Text</p>' } = {}) {
    return [
      `<html class="client-nojs" lang="${lang}" dir="${dir}"><head><title>Foo - Wikipedia</title>`,
      '<link rel="stylesheet" href="/w/load.php?modules=site.styles"><script>head()</script></head>',
      '<body class="mediawiki ltr skin-vector ns-0 page-Foo skin-vector-legacy">',
      '<div id="content" class="mw-body">',
      '<div id="siteNotice">Donate now</div>',
      '<h1 id="firstHeading" class="firstHeading"><span class="mw-page-title-main">Foo</span></h1>',
      '<div id="bodyContent" class="vector-body">',
      '<div id="siteSub">From Wikipedia</div>',
      '<a class="mw-jump-link" href="#searchInput">Jump to search</a>',
      '<div id="mw-content-text" class="mw-body-content"><div class="mw-parser-output">',
      '<div id="toc" class="toc"><input type="checkbox" id="toctogglecheckbox"><div class="toctitle"><h2 id="mw-toc-heading">Inhalt</h2></div>',
      '<ul><li class="toclevel-1"><a href="#History"><span class="tocnumber">1</span> <span class="toctext">History</span></a></li></ul></div>',
      content,
      '</div></div>',
      '<div id="catlinks" class="catlinks"><a href="/wiki/Category:Bar">Bar</a></div>',
      '</div></div>',
      '<div id="mw-navigation">',
      '<nav id="p-personal"><ul><li><a href="/wiki/Special:UserLogin">Log in</a></li></ul></nav>',
      '<nav id="p-associated-pages"><ul><li id="ca-nstab-main" class="selected"><a href="/wiki/Foo" title="View the page [c]"><span>Article</span></a></li>',
      '<li id="ca-talk" class="new"><a href="/w/index.php?title=Talk:Foo&amp;action=edit&amp;redlink=1"><span>Talk</span></a></li></ul></nav>',
      '<nav id="p-views"><ul><li id="ca-view" class="selected"><a href="/wiki/Foo"><span>Read</span></a></li>',
      '<li id="ca-edit"><a href="/w/index.php?title=Foo&amp;action=edit"><span>Edit</span></a></li>',
      '<li id="ca-history"><a href="/w/index.php?title=Foo&amp;action=history"><span>View history</span></a></li></ul></nav>',
      '<form id="searchform" action="/w/index.php"><input id="searchInput" type="search" name="search" placeholder="Wikipedia durchsuchen"></form>',
      '<div id="mw-panel"><nav id="p-navigation"><a href="/wiki/Special:Random">Random article</a></nav>',
      '<nav id="p-wikibase-otherprojects"><a href="https://www.wikidata.org/wiki/Q1">Wikidata item</a></nav>',
      '<nav id="p-lang"><h3 id="p-lang-label"><span>In anderen Sprachen</span></h3><ul>',
      '<li class="interlanguage-link interwiki-fr"><a href="https://fr.wikipedia.org/wiki/Fou" title="Fou – French" lang="fr" hreflang="fr"><span>Français</span></a></li>',
      '<li class="interlanguage-link interwiki-de"><a href="https://de.wikipedia.org/wiki/Fu" title="Fu – German" lang="de" hreflang="de"><span>Deutsch</span></a></li>',
      '</ul></nav></div></div>',
      '<footer id="footer"><ul id="footer-info"><li id="footer-info-lastmod"> Last edited yesterday.</li>',
      '<li id="footer-info-copyright">Text under <a href="https://en.wikipedia.org/wiki/Wikipedia:CC_BY-SA">CC BY-SA</a>; see the <a href="https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use">Terms of Use</a>.</li></ul>',
      '<ul id="footer-places"><li><a href="/wiki/Wikipedia:About">About Wikipedia</a></li></ul></footer>',
      '<script>tail()</script></body></html>',
    ].join('');
  }

  async function processPage(page, params = '') {
    const result = await utils.processHtml(
      { url: 'https://en.wikipedia.org/wiki/Foo?useskin=vector', html: page },
      'https://en.wikipedia.org/wiki/Foo',
      params,
      'en',
      {},
      'csrf-token'
    );
    expect(result.success).toBe(true);
    return result.html;
  }

  test('processHtml() builds the Wikiless page around the article and drops Wikipedia\'s interface', async () => {
    const html = await processPage(wikipediaPage({ lang: 'ar', dir: 'rtl' }), 'oldid=1');

    expect(html).toMatch(/^<!DOCTYPE html>\n<html lang="ar" dir="rtl" class="client-nojs skin-theme-clientpref-os">/);
    expect(html).toContain('<title>Foo - Wikipedia</title>');
    expect(html).toContain('<link rel="stylesheet" href="/wikiless.css?v=');
    expect(html).toContain('<link rel="canonical" href="https://en.wikipedia.org/wiki/Foo?oldid=1">');
    // Templates ship their responsive and dark mode rules for the current skin.
    expect(html).toContain('<body class="mediawiki ltr skin-vector ns-0 page-Foo skin-vector-2022 skin--responsive">');

    expect(html).toContain('<a class="wl-brand" href="/?lang=en">');
    expect(html).toContain('placeholder="Wikipedia durchsuchen"');
    expect(html).toContain('<a href="https://en.wikipedia.org/wiki/Foo?oldid=1">View on Wikipedia</a>');
    expect(html).toContain('<a href="/preferences?back=%2Fwiki%2FFoo%3Foldid%3D1">Preferences</a>');

    expect(html).toContain('<h1 id="firstHeading" class="firstHeading"><span class="mw-page-title-main">Foo</span></h1>');
    expect(html).toContain('<div id="siteSub">From Wikipedia</div>');
    expect(html).toContain('<p>Text</p>');
    expect(html).toContain('<a href="/wiki/Category:Bar?lang=en">Bar</a>');

    for(const dropped of ['Donate now', 'Log in', 'Random article', 'Wikidata item', 'About Wikipedia', 'Jump to search', 'load.php', 'head()', 'tail()', '>Edit<']) {
      expect(html).not.toContain(dropped);
    }
  });

  test('processHtml() moves the contents, languages and tabs into the page shell', async () => {
    const html = await processPage(wikipediaPage());

    // The contents leave the article and keep Wikipedia's translated heading.
    expect(html).toContain('<main id="content" class="wl-main mw-body wl-has-toc">');
    expect(html).toMatch(/<nav class="wl-toc"[^>]*><input type="checkbox" id="wl-toc-toggle" class="wl-toc-toggle"><label for="wl-toc-toggle" id="wl-toc-label">Inhalt<\/label><ul><li class="toclevel-1"><a href="#History">/);
    expect(html).not.toContain('id="toc"');
    expect(html.indexOf('class="wl-toc"')).toBeLessThan(html.indexOf('id="bodyContent"'));

    expect(html).toContain('<span class="wl-menu-label">In anderen Sprachen</span><span class="wl-menu-count">2</span>');
    expect(html).toContain('<li><a href="/wiki/Fou?lang=fr" lang="fr" hreflang="fr" title="Fou – French"><span>Français</span></a></li>');

    // Tabs lose the tooltips that advertise Wikipedia's keyboard shortcuts.
    expect(html).toContain('<nav class="wl-tabs"><ul><li class="selected"><a href="/wiki/Foo?lang=en"><span>Article</span></a></li><li class="new"><a href="/w/index.php?title=Talk%3AFoo&amp;action=edit&amp;redlink=1&amp;lang=en"><span>Talk</span></a></li></ul>');
    expect(html).toContain('<ul><li class="selected"><a href="/wiki/Foo?lang=en"><span>Read</span></a></li><li><a href="/w/index.php?title=Foo&amp;action=history&amp;lang=en"><span>View history</span></a></li></ul></nav>');
  });

  test('processHtml() keeps the licence notice and leaves its Wikimedia Foundation links alone', async () => {
    const html = await processPage(wikipediaPage());

    expect(html).toContain('<footer class="wl-footer"><p>Last edited yesterday.</p><p>Text under <a href="/wiki/Wikipedia:CC_BY-SA?lang=en">CC BY-SA</a>; see the <a href="https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use">Terms of Use</a>.</p></footer>');
  });

  test('processHtml() renders pages without a contents box or Wikipedia page structure', async () => {
    const html = await processPage('<html><head></head><body><p>Only text</p></body></html>');

    expect(html).toContain('<main id="content" class="wl-main mw-body">');
    expect(html).not.toContain('wl-toc');
    expect(html).not.toContain('wl-tabs');
    expect(html).toContain('<div id="bodyContent" class="wl-content"><p>Only text</p></div>');
    expect(html).not.toContain('<footer');
  });

  test('processHtml() removes what only Wikipedia\'s editors and scripts use', async () => {
    const html = await processPage(wikipediaPage({
      content: [
        '<section data-mw-section-id="1" id="mwAQ"><div class="mw-heading mw-heading2"><h2 id="History">History</h2>',
        '<span class="mw-editsection">[<a href="/w/index.php?title=Foo&amp;action=edit&amp;section=1">edit</a>]</span></div>',
        '<p id="mwAg" about="#mwt1" data-mw=\'{"parts":[{"template":{}}]}\'>See <a href="#mwBQ">below</a> and <a href="#cite_note-1">[1]</a>.</p>',
        '<p id="mwBQ">Target</p><ol><li id="cite_note-1">Source</li></ol>',
        '<link rel="mw:PageProp/Category" href="./Category:Foo"><meta property="mw:PageProp/toc">',
        '<style data-mw-deduplicate="TemplateStyles:r1">.mw-parser-output .hatnote{font-style:italic}</style>',
        '</section>',
      ].join(''),
    }));

    expect(html).toContain('<h2 id="History">History</h2>');
    expect(html).toContain('<li id="cite_note-1">Source</li>');
    // Generated ids go, unless something on the page links to them.
    expect(html).toContain('<section data-mw-section-id="1">');
    expect(html).toContain('<p>See <a href="#mwBQ">below</a>');
    expect(html).toContain('<p id="mwBQ">Target</p>');
    expect(html).not.toContain('data-mw=');
    expect(html).not.toContain('about=');
    expect(html).not.toContain('mw-editsection');
    expect(html).not.toContain('mw:PageProp');
    // Styles that templates bring along are part of the article.
    expect(html).toContain('.mw-parser-output .hatnote{font-style:italic}');
  });

  test('processHtml() lets wide tables scroll but leaves floated ones in the text flow', async () => {
    const html = await processPage(wikipediaPage({
      content: [
        '<table class="wikitable sortable"><tr><td>wide</td></tr></table>',
        '<table class="wikitable floatright"><tr><td>floated</td></tr></table>',
        '<table class="wikitable infobox float-right"><tr><td>box</td></tr></table>',
        '<table class="wikitable" style="float: left"><tr><td>styled</td></tr></table>',
      ].join(''),
    }));

    expect(html).toContain('<div class="wl-table"><table class="wikitable sortable"><tr><td>wide</td></tr></table></div>');
    expect(html.match(/class="wl-table"/g)).toHaveLength(1);
  });

  test('processHtml() strips scripts, frames, and event handlers', async () => {
    const html = await processPage(wikipediaPage({
      content: '<a href="/wiki/Foo" onClick="evil()">Foo</a><div onload="evil()"></div><script>bad()</script><iframe src="https://evil.test"></iframe><object data="x"></object><embed src="x"><base href="https://evil.test/">',
    }));

    for(const removed of ['onClick', 'onload', '<script', '<iframe', '<object', '<embed', '<base']) {
      expect(html).not.toContain(removed);
    }
    expect(html).toContain('<a href="/wiki/Foo?lang=en">Foo</a>');
  });

  test('processHtml() rewrites links, forms, and media URLs in the article', async () => {
    const html = await processPage(wikipediaPage({
      content: [
        '<form action="/w/index.php"></form>',
        '<a href="https://en.wikipedia.org/wiki/Bar?oldid=2#History">Bar</a>',
        '<map><area href="https://en.wikipedia.org/wiki/Baz"></map>',
        '<img src="//upload.wikimedia.org/wikipedia/commons/Foo.png">',
        '<img src="https://thumb.wikimedia.org/wikipedia/commons/thumb/8/87/Foo.svg/40px-Foo.svg.png?utm_source=en.wikipedia.org&amp;utm_campaign=parser&amp;utm_content=thumbnail">',
        '<img src="https://maps.wikimedia.org/map.png">',
        '<a href="https://www.wikidata.org/wiki/Q1">Q1</a>',
      ].join(''),
    }));

    expect(html).toContain('<form action="/w/index.php"><input type="hidden" name="_csrf" value="csrf-token"><input type="hidden" name="lang" value="en"></form>');
    expect(html).toContain('href="/wiki/Bar?oldid=2&lang=en#History"');
    expect(html).toContain('href="/wiki/Baz?lang=en"');
    expect(html).toContain('src="/media/wikipedia/commons/Foo.png"');
    expect(html).toContain('src="/media/thumb_wikimedia_org/wikipedia/commons/thumb/8/87/Foo.svg/40px-Foo.svg.png?utm_source=en.wikipedia.org&amp;utm_campaign=parser&amp;utm_content=thumbnail"');
    expect(html).toContain('src="/media/maps_wikimedia_org/map.png"');
    expect(html).toContain('href="/wiki/Q1"');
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
    expect(utils.applyUserMods).toHaveBeenCalledWith('<html></html>', 'dark');
    // One responsive page for every device: only cookies change the response.
    expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Cookie');
    expect(res.setHeader).not.toHaveBeenCalledWith('X-Wikiless-Device', expect.anything());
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
        html: '<html><head></head><body><p>History</p></body></html>',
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

  test.each([
    ['dark', 'night', 'dark'],
    ['white', 'day', 'white'],
    [undefined, 'os', ''],
  ])('preferencesPage() shows and applies the %s theme', (theme, mode, selected) => {
    const html = utils.preferencesPage({ cookies: { default_lang: 'de', theme }, query: {} });

    expect(html).toContain(`class="client-nojs skin-theme-clientpref-${mode}"`);
    expect(html).toContain(`<option value="${selected}" selected>`);
    expect(html.match(/<option value="(|white|dark)" selected>/g)).toHaveLength(1);
    expect(html).toContain('<option value="de" selected>');
    expect(html).toContain('<a class="wl-brand" href="/?lang=de">');
  });

  test.each([
    ['dracula-light', 'day'],
    ['dracula-dark', 'night'],
    ['dracula-auto', 'os'],
  ])('preferencesPage() selects the %s preference', (theme, mode) => {
    const html = utils.preferencesPage({ cookies: { default_lang: 'en', theme }, query: {} });

    expect(html).toContain(`class="client-nojs skin-theme-clientpref-${mode} skin-theme-dracula"`);
    expect(html).toContain(`<option value="${theme}" selected>`);
    expect(html.match(/<option value="(?:|white|dark|dracula-(?:light|dark|auto))" selected>/g)).toHaveLength(1);
  });

  test('aboutPage() shows static/about.html inside the page shell', async () => {
    const source = await fs.readFile(path.join(__dirname, '../static/about.html'), 'utf8');
    const html = await utils.aboutPage({ cookies: { theme: 'dark' }, query: {} });

    expect(html).toContain('class="client-nojs skin-theme-clientpref-night"');
    expect(html).toContain('<link rel="stylesheet" href="/wikiless.css?v=');
    expect(html).toContain('<header class="wl-header">');
    expect(html).toContain(`<title>${source.match(/<title>([^<]*)<\/title>/)[1]}</title>`);
    expect(html).toContain(source.match(/<h1>[^<]*<\/h1>/)[0]);
    expect(html).not.toMatch(/Tiekoetter\.com|www\.tiekoetter\.com|forum\.tiekoetter\.com|Anubis/);
    expect(html).toContain(`<h4>Wikiless version</h4><p>${require('../package.json').version}</p>`);
    // Crawler directives of the original document are kept.
    for(const meta of source.match(/<meta name="(?!viewport)[^>]*>/g)) {
      expect(html).toContain(meta);
    }
  });

  test('instance settings customize the shared shell and About page with escaped text', async () => {
    Object.assign(config, {
      instance_name: 'Community <Wiki>',
      operator_name: 'Friends & readers',
      instance_notice: '<strong>Maintenance</strong>',
      services_url: 'https://example.org/services?a=1&b=2',
      donation_url: 'https://example.org/donate',
      forum_url: 'https://example.org/forum',
    });

    const html = await utils.aboutPage({ cookies: {}, query: {} });
    expect(html).toContain('<title>About - Community &lt;Wiki&gt;</title>');
    expect(html).toContain('<span>Community &lt;Wiki&gt;</span>');
    expect(html).toContain('<h2>Friends &amp; readers</h2>');
    expect(html).toContain('<p>&lt;strong&gt;Maintenance&lt;/strong&gt;</p>');
    expect(html).toContain('<a href="https://example.org/services?a=1&amp;b=2">Services</a>');
    expect(html).toContain('<a href="https://example.org/donate">Donate</a>');
    expect(html).toContain('<a href="https://example.org/forum">Forum</a>');
    expect(utils.preferencesPage({ cookies: {}, query: {} }))
      .toContain('<title>Preferences - Community &lt;Wiki&gt;</title>');
  });

  test('changing the instance name uses a different rendered page cache', async () => {
    fakeRedis.get.mockResolvedValue('<html>cached</html>');
    await utils.download('https://en.wikipedia.org/wiki/Foo');
    const defaultKey = fakeRedis.get.mock.calls[0][0];
    config.instance_name = 'Community Wiki';
    await utils.download('https://en.wikipedia.org/wiki/Foo');
    expect(fakeRedis.get.mock.calls[1][0]).not.toBe(defaultKey);
  });

  test('a custom About file replaces the default content but keeps the shell', async () => {
    config.about_file = '/custom/about.html';
    const readFile = jest.spyOn(fs, 'readFile').mockResolvedValue(
      '<html><head><title>Community</title></head><body><h1>Welcome</h1></body></html>'
    );
    try {
      const html = await utils.aboutPage({ cookies: {}, query: {} });
      expect(readFile).toHaveBeenCalledWith('/custom/about.html', 'utf8');
      expect(html).toContain('<title>Community</title>');
      expect(html).toContain('<h1>Welcome</h1>');
      expect(html).toContain('<header class="wl-header">');
      expect(html).not.toContain('Wikiless version');
    } finally {
      readFile.mockRestore();
    }
  });

  test('an unreadable custom About file fails explicitly', async () => {
    config.about_file = path.join(__dirname, '../media/__test__/missing-about.html');
    await expect(utils.aboutPage({ cookies: {}, query: {} })).rejects.toThrow();
  });
});
