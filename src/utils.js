module.exports = function Utils(redis, gotClient = null) {
  // Called without `new`, `this` would be the global object and every helper
  // below would become a global.
  if(!(this instanceof Utils)) {
    return new Utils(redis, gotClient)
  }

  const config = require('../wikiless.config')
  const parser = require('node-html-parser')
  const fs = require('fs').promises
  const { createWriteStream } = require('fs')
  const path = require('path')
  const crypto = require('crypto')
  const stream = require('stream')
  const { promisify } = require('util')
  const pipeline = promisify(stream.pipeline)
  const stylesheetVersion = '4'
  const wikipediaPageCacheVersion = '6'
  // Attributes Wikipedia adds for its editors. They make up a large share of
  // the markup and readers never need them.
  const editorAttributes = new Set(['data-mw', 'data-parsoid', 'about'])
  const generatedId = /^mw[A-Za-z0-9_][A-Za-z0-9_-]{1,4}$/

  let _got = gotClient;
  let proxyAgentsPromise = null;
  let wikipediaBackoffUntil = 0;
  // Downloads in progress, keyed by cache file, so that concurrent requests
  // for one file share a single upstream request and temp file.
  const mediaDownloads = new Map();

  function retryAfterMilliseconds(value, now = Date.now()) {
    if(value === undefined || value === null || value === '') {
      return null
    }

    const seconds = Number(value)
    if(Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000
    }

    const date = Date.parse(value)
    if(Number.isFinite(date)) {
      return Math.max(0, date - now)
    }

    return null
  }

  function backoffSeconds(now = Date.now()) {
    return Math.max(1, Math.ceil((wikipediaBackoffUntil - now) / 1000))
  }

  function mediaRootForUrl(url) {
    if(url.hostname === 'maps.wikimedia.org') {
      return path.resolve(__dirname, '../media/maps_wikimedia_org')
    }
    if(url.hostname === 'thumb.wikimedia.org') {
      return path.resolve(__dirname, '../media/thumb_wikimedia_org')
    }
    if(url.hostname === 'wikimedia.org' && url.pathname.startsWith('/api/')) {
      return path.resolve(__dirname, '../media/api')
    }
    return path.resolve(__dirname, '../media')
  }

  function mediaFetchUrlForUrl(url, mediaFilePath) {
    const search = url.search || ''
    if(url.hostname === 'maps.wikimedia.org') {
      return `https://maps.wikimedia.org${mediaFilePath.urlPath}${search}`
    }
    if(url.hostname === 'thumb.wikimedia.org') {
      return `https://thumb.wikimedia.org${mediaFilePath.urlPath}${search}`
    }
    if(url.hostname === 'wikimedia.org') {
      return `https://wikimedia.org/api${mediaFilePath.urlPath}${search}`
    }
    if(url.hostname.endsWith('.wikipedia.org')) {
      const lang = encodeURIComponent(url.hostname.slice(0, -'.wikipedia.org'.length))
      return `https://${lang}.wikipedia.org${mediaFilePath.urlPath.replace(/^\/api\/[^/]+/, '')}${search}`
    }
    return `https://upload.wikimedia.org${mediaFilePath.urlPath}${search}`
  }

  function mediaCachePathForUrl(url, filePath) {
    if(!url.search) {
      return filePath
    }

    const queryHash = crypto.createHash('sha256').update(url.search).digest('hex').slice(0, 16)
    const parsed = path.posix.parse(filePath)
    const filename = `${parsed.name}.${queryHash}${parsed.ext}`
    return path.posix.join(parsed.dir, filename)
  }

  function mediaRequestPath(req) {
    try {
      return new URL(req.url, 'https://wikiless.local').pathname
    } catch(err) {
      return req.url.split('?')[0]
    }
  }

  function mediaRequestSearch(req) {
    try {
      return new URL(req.url, 'https://wikiless.local').search
    } catch(err) {
      const params = new URLSearchParams(req.query).toString()
      return params ? `?${params}` : ''
    }
  }

  function removeTrackingParameters(search) {
    const params = new URLSearchParams(search)
    for(const key of [...params.keys()]) {
      if(/^utm_/i.test(key)) {
        params.delete(key)
      }
    }
    const filtered = params.toString()
    return filtered ? `?${filtered}` : ''
  }

  function wikipediaContextFromMapsUrl(url) {
    const domain = url.searchParams.get('domain')
    const title = url.searchParams.get('title')
    if(!domain || !title) {
      return null
    }

    let domainUrl
    try {
      domainUrl = new URL(`https://${domain}`)
    } catch(err) {
      return null
    }

    const wikipediaSuffix = '.wikipedia.org'
    if(!domainUrl.hostname.endsWith(wikipediaSuffix) || !this.validLang(domainUrl.hostname.slice(0, -wikipediaSuffix.length))) {
      return null
    }

    const origin = `https://${domainUrl.hostname}`
    const referer = new URL(`/wiki/${encodeURIComponent(title)}`, origin)
    const revid = url.searchParams.get('revid')
    if(revid && /^\d+$/.test(revid)) {
      referer.searchParams.set('oldid', revid)
    }

    return { origin, referer: referer.href }
  }

  function wikipediaContextFromRequest(req) {
    if(!req) {
      return null
    }

    const refererHeader = req.headers?.referer || req.headers?.referrer
    if(!refererHeader) {
      return null
    }

    let referer
    let wikilessOrigin
    try {
      wikilessOrigin = new URL(`${global.protocol || 'https://'}${config.domain}`)
      referer = new URL(refererHeader, wikilessOrigin)
    } catch(err) {
      return null
    }

    if(referer.hostname !== wikilessOrigin.hostname || !referer.pathname.startsWith('/wiki/')) {
      return null
    }

    let lang = referer.searchParams.get('lang') || req.query?.lang || req.cookies?.default_lang || config.default_lang
    lang = this.mapToWikiSubdomain(lang)
    if(!this.validLang(lang)) {
      return null
    }

    const origin = `https://${lang}.wikipedia.org`
    const wikipediaReferer = new URL(referer.pathname, origin)
    const oldid = referer.searchParams.get('oldid')
    if(oldid && /^\d+$/.test(oldid)) {
      wikipediaReferer.searchParams.set('oldid', oldid)
    }

    return { origin, referer: wikipediaReferer.href }
  }

  function wikipediaContextFromTargetUrl(url) {
    const wikipediaSuffix = '.wikipedia.org'
    if(url.hostname.endsWith(wikipediaSuffix) && this.validLang(url.hostname.slice(0, -wikipediaSuffix.length))) {
      const origin = `https://${url.hostname}`
      const referer = new URL(url.pathname.replace(/^\/api\/rest_v1\/page\/pdf\//, '/wiki/'), origin)
      return { origin, referer: referer.href }
    }

    const lang = this.mapToWikiSubdomain(config.default_lang)
    if(this.validLang(lang)) {
      const origin = `https://${lang}.wikipedia.org`
      return { origin, referer: `${origin}/` }
    }

    return null
  }

  function mediaRequestHeaders(url, req = null) {
    const headers = { 'User-Agent': config.wikimedia_useragent }
    const context =
      (url.hostname === 'maps.wikimedia.org' ? wikipediaContextFromMapsUrl.call(this, url) : null) ||
      wikipediaContextFromRequest.call(this, req) ||
      wikipediaContextFromTargetUrl.call(this, url)

    if(context) {
      headers.Referer = context.referer
      headers.Origin = context.origin
    }

    return headers
  }

  function noProxyMatches(url) {
    const noProxy = config.no_proxy
    if(!noProxy) {
      return false
    }

    const host = url.hostname.toLowerCase()
    const hostWithPort = `${host}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`
    return noProxy.split(',').some((entry) => {
      entry = entry.trim().toLowerCase()
      if(!entry) {
        return false
      }
      if(entry === '*') {
        return true
      }
      if(entry === host || entry === hostWithPort) {
        return true
      }
      if(entry.startsWith('*.')) {
        return host.endsWith(entry.slice(1))
      }
      if(entry.startsWith('.')) {
        return host === entry.slice(1) || host.endsWith(entry)
      }
      return false
    })
  }

  function proxyAgentConstructor(mod, name) {
    return mod[name] || (mod.default && mod.default[name]) || mod.default
  }

  function loadProxyAgentModule(name) {
    try {
      return Promise.resolve(require(name))
    } catch(err) {
      if(err.code !== 'ERR_REQUIRE_ESM') {
        throw err
      }
      return import(name)
    }
  }

  async function loadProxyAgents() {
    if(!proxyAgentsPromise) {
      proxyAgentsPromise = Promise.all([
        loadProxyAgentModule('http-proxy-agent'),
        loadProxyAgentModule('https-proxy-agent')
      ]).then(([httpProxyAgent, httpsProxyAgent]) => ({
        HttpProxyAgent: proxyAgentConstructor(httpProxyAgent, 'HttpProxyAgent'),
        HttpsProxyAgent: proxyAgentConstructor(httpsProxyAgent, 'HttpsProxyAgent')
      }))
    }
    return proxyAgentsPromise
  }

  async function gotOptionsForUrl(url, options) {
    if(!config.http_proxy || noProxyMatches(url)) {
      return options
    }

    const { HttpProxyAgent, HttpsProxyAgent } = await loadProxyAgents()
    return {
      ...options,
      agent: {
        http: new HttpProxyAgent(config.http_proxy),
        https: new HttpsProxyAgent(config.http_proxy),
        ...(options.agent || {})
      }
    }
  }

  function wikipediaDownloadLang(url) {
    const wikipediaSuffix = '.wikipedia.org'
    if(url.protocol !== 'https:' || !url.hostname.endsWith(wikipediaSuffix)) {
      return null
    }

    const lang = url.hostname.slice(0, -wikipediaSuffix.length)
    if(!this.validLang(lang)) {
      return null
    }

    if(url.pathname !== '/' && !url.pathname.startsWith('/wiki/') && !url.pathname.startsWith('/w/')) {
      return null
    }

    return lang
  }

  // Wikipedia answers "Download as PDF" with a redirect to its REST API.
  function pdfRedirectUrl(response, requestUrl) {
    const location = response?.headers?.location
    if(!location || !(response.statusCode >= 300 && response.statusCode < 400)) {
      return null
    }

    let target
    try {
      target = new URL(location, response.url || requestUrl)
    } catch(err) {
      return null
    }

    if(!target.hostname.endsWith('.wikipedia.org') || !target.pathname.startsWith('/api/rest_v1/page/pdf/')) {
      return null
    }
    return target.href
  }

  function isHtmlContentType(contentType) {
    return /^\s*(text\/html|application\/xhtml\+xml)\s*(;|$)/i.test(contentType)
  }

  function wikipediaPageCacheKey(url) {
    return `wikiless:page:v${wikipediaPageCacheVersion}:${encodeURIComponent(config.instance_name || 'Wikiless')}:${url}`
  }

  function encodeMediaPathSegment(decoded) {
    return encodeURIComponent(decoded)
  }

  function encodeMapPathSegment(decoded) {
    return encodeURIComponent(decoded)
      .replace(/%2C/gi, ',')
      .replace(/%40/gi, '@')
  }

  function normalizeMediaPathFromRequest(rawPath, encodeSegment = encodeMediaPathSegment) {
    if(typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.includes('\0') || rawPath.includes('\\')) {
      return null
    }

    const decodedSegments = []
    const encodedSegments = []
    const segments = rawPath.split('/').slice(1)
    for(let i = 0; i < segments.length; i++) {
      let decoded
      try {
        decoded = decodeURIComponent(segments[i])
      } catch(err) {
        return null
      }

      if(!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
        return null
      }
      decodedSegments.push(decoded)
      encodedSegments.push(encodeSegment(decoded))
    }

    return {
      filePath: `/${decodedSegments.join('/')}`,
      urlPath: `/${encodedSegments.join('/')}`
    }
  }

  this.validMediaUrl = (url) => {
    if(url.protocol !== 'https:') {
      return false
    }
    if(['upload.wikimedia.org', 'thumb.wikimedia.org', 'maps.wikimedia.org', 'wikimedia.org'].includes(url.hostname)) {
      return true
    }
    const wikipediaSuffix = '.wikipedia.org'
    if(url.hostname.endsWith(wikipediaSuffix)) {
      const lang = url.hostname.slice(0, -wikipediaSuffix.length)
      return this.validLang(lang)
    }
    return false
  }

  this.download = async (url, params = '') => {
    if (!url) return { success: false, reason: 'MISSING_URL' };

    if (!_got) {
      const mod = await import('got');
      _got = mod.default;
    }
  
    if (url.includes('?')) {
      const wikipage = url.split('wikipedia.org/wiki/')[1];
      if (wikipage) url = url.replace(wikipage, encodeURIComponent(wikipage));
    }
  
    let u
    try {
      u = new URL(url);
    } catch (err) {
      return { success: false, reason: 'INVALID_URL' };
    }

    const downloadLang = wikipediaDownloadLang.call(this, u)
    if(!downloadLang) {
      return { success: false, reason: 'INVALID_URL' };
    }

    if (params) {
      for(const [key, value] of new URLSearchParams(params)) {
        u.searchParams.set(key, value)
      }
    }
    u.searchParams.set('useskin', 'vector');
    url = `https://${downloadLang}.wikipedia.org${u.pathname}${u.search}`;
    const cacheKey = wikipediaPageCacheKey(url)
  
    const UA = config.wikimedia_useragent;
  
    try {
      if (!redis.isOpen) await redis.connect();
      const cached = await redis.get(cacheKey);
      if (cached) {
        console.log('Got key %s from cache.', url);
        return { success: true, html: cached, processed: true, url, cacheKey };
      }
    } catch (err) {
      console.error('Redis GET error for %s:', url, err);
    }

    if(wikipediaBackoffUntil > Date.now()) {
      return {
        success: false,
        reason: 'INVALID_HTTP_RESPONSE: 429',
        statusCode: 429,
        retryAfter: backoffSeconds()
      }
    }
  
    try {
      const response = await _got(url, await gotOptionsForUrl(u, {
        headers: { 'User-Agent': UA },
        timeout: { request: 10000 },
        // A 429 is shared state for this upstream, not a reason for every
        // incoming request to independently retry it several times.
        retry: { limit: 0 },
        // A PDF is binary and belongs to the media proxy. Hand the redirect
        // back to the caller instead of downloading it as a wiki page.
        followRedirect: (redirect) => !pdfRedirectUrl(redirect, url)
      }));

      const pdfUrl = pdfRedirectUrl(response, url)
      if(pdfUrl) {
        return { success: false, reason: 'REDIRECT', url: pdfUrl }
      }

      // /w/ also serves raw wikitext, JSON and other formats. Only rendered
      // pages may be processed, cached and sent to browsers as HTML.
      const contentType = response.headers?.['content-type']
      if(contentType && !isHtmlContentType(contentType)) {
        console.error('Refusing %s: unsupported content-type=%s', url, contentType)
        return { success: false, reason: 'UNSUPPORTED_CONTENT_TYPE', statusCode: 404 }
      }

      console.log('Fetched %s from Wikipedia.', url);
      return { success: true, html: response.body, processed: false, url, cacheKey };
    } catch (err) {
      const status = err.response?.statusCode ?? 'NO_RESPONSE';
      const retryAfterHeader = err.response?.headers?.['retry-after']
      let retryAfter

      if(status === 429) {
        const now = Date.now()
        const delay = retryAfterMilliseconds(retryAfterHeader, now) ?? 30_000
        wikipediaBackoffUntil = Math.max(wikipediaBackoffUntil, now + delay)
        retryAfter = backoffSeconds(now)
      }

      console.error(
        'Download error for %s: status=%s code=%s retry-after=%s content-type=%s',
        url,
        status,
        err.code ?? err.message,
        retryAfterHeader ?? 'none',
        err.response?.headers?.['content-type'] ?? 'unknown'
      );
      return {
        success: false,
        reason: status === 404 ? 'REDIRECT' : `INVALID_HTTP_RESPONSE: ${status}`,
        url: status === 404 ? 'https://wikipedia.org/' : undefined,
        statusCode: Number.isInteger(status) ? status : undefined,
        retryAfter
      };
    }
  };

  function wikipediaPageUrl(lang, rawPath = '/') {
    const subdomain = this.mapToWikiSubdomain(lang)
    const origin = `https://${subdomain}.wikipedia.org`
    let target

    try {
      target = new URL(rawPath, origin)
    } catch(err) {
      target = new URL('/', origin)
    }

    // Always leave Wikiless for the selected Wikipedia language, and do not
    // forward parameters that only have meaning on this frontend.
    target.protocol = 'https:'
    target.host = `${subdomain}.wikipedia.org`
    for(const parameter of ['lang', 'theme', 'default_lang', 'useskin']) {
      target.searchParams.delete(parameter)
    }

    return target.href
  }

  function escapeHtmlAttribute(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  }

  function localWikipediaHref(rawHref, currentLang) {
    if(typeof rawHref !== 'string' || !rawHref) {
      return null
    }

    const wikipediaSuffix = '.wikipedia.org'
    const currentSubdomain = this.mapToWikiSubdomain(currentLang)
    const currentOrigin = `https://${currentSubdomain}.wikipedia.org`
    let target
    let linkLang = currentLang

    try {
      target = new URL(rawHref, currentOrigin)
    } catch(err) {
      return null
    }

    if(!target.hostname.endsWith(wikipediaSuffix)) {
      return null
    }

    const targetSubdomain = target.hostname.slice(0, -wikipediaSuffix.length)
    if(targetSubdomain !== currentSubdomain) {
      if(!this.validLang(targetSubdomain)) {
        return null
      }
      linkLang = targetSubdomain
    }

    if(!target.pathname.startsWith('/wiki/') && !target.pathname.startsWith('/w/')) {
      return null
    }

    target.searchParams.set('lang', linkLang)
    return `${target.pathname}${target.search}${target.hash}`
  }

  const icons = {
    search: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m13.2 12 4.4 4.4-1.2 1.2-4.4-4.4a7 7 0 1 1 1.2-1.2ZM8 13.3A5.3 5.3 0 1 0 8 2.7a5.3 5.3 0 0 0 0 10.6Z"/></svg>',
    languages: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.2a7.8 7.8 0 1 0 0 15.6 7.8 7.8 0 0 0 0-15.6Zm-7.6 7.8h15.2M10 2.2c-2.7 2.9-2.7 12.7 0 15.6m0-15.6c2.7 2.9 2.7 12.7 0 15.6"/></svg>'
  }

  // The page shell shared by wiki pages, the preferences and the about page.
  // `main` and `footer` are trusted HTML, everything else is escaped here.
  function renderDocument({ title, lang, htmlLang = 'en', dir = 'ltr', bodyClass = '', searchLabel = 'Search Wikipedia', wikipediaUrl = '', backPath = '/', head = '', main, footer = '' }) {
    const escapedLang = escapeHtmlAttribute(lang)
    const escapedSearchLabel = escapeHtmlAttribute(searchLabel)
    const instanceName = escapeHtmlAttribute(config.instance_name || 'Wikiless')

    return `<!DOCTYPE html>
<html lang="${escapeHtmlAttribute(htmlLang)}" dir="${dir === 'rtl' ? 'rtl' : 'ltr'}" class="client-nojs skin-theme-clientpref-os">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtmlAttribute(title)}</title>
<link rel="stylesheet" href="/wikiless.css?v=${stylesheetVersion}">
<link rel="icon" href="/wikiless-favicon.ico" sizes="16x16 32x32 48x48">
${[32, 48, 96, 192].map((size) => `<link rel="icon" href="/wikiless-favicon-${size}.webp" type="image/webp" sizes="${size}x${size}">`).join('\n')}
<link rel="icon" href="/wikiless-favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
${head}</head>
<body class="${escapeHtmlAttribute(bodyClass)}">
<header class="wl-header">
<div class="wl-header-inner">
<a class="wl-brand" href="/?lang=${encodeURIComponent(lang)}"><img src="/wikiless-favicon.svg" alt="" width="32" height="32"><span>${instanceName}</span></a>
<form class="wl-search" action="/w/index.php" method="get" role="search">
<input type="search" name="search" placeholder="${escapedSearchLabel}" aria-label="${escapedSearchLabel}" autocomplete="off" autocapitalize="none" spellcheck="false">
<input type="hidden" name="lang" value="${escapedLang}">
<button type="submit" aria-label="${escapedSearchLabel}">${icons.search}</button>
</form>
<nav class="wl-nav" aria-label="${instanceName}">
${wikipediaUrl ? `<a href="${escapeHtmlAttribute(wikipediaUrl)}">View on Wikipedia</a>` : ''}
<a href="/about">About</a>
<a href="/preferences?back=${encodeURIComponent(backPath)}">Preferences</a>
</nav>
</div>
</header>
${main}
${footer ? `<footer class="wl-footer">${footer}</footer>` : ''}
</body>
</html>`
  }

  function menuHtml(className, label, count, items) {
    return `<details class="wl-menu ${className}"><summary>${className === 'wl-languages' ? icons.languages : ''}<span class="wl-menu-label">${label}</span>${count ? `<span class="wl-menu-count">${count}</span>` : ''}</summary><ul>${items.join('')}</ul></details>`
  }

  // Turns the <li> of a Wikipedia menu into a plain link item. Only links to
  // other languages keep their tooltip; elsewhere it advertises keyboard
  // shortcuts that need Wikipedia's scripts.
  function linkItemHtml(item) {
    const link = item.querySelector('a')
    if(!link || !link.getAttribute('href')) {
      return ''
    }

    const classes = ['selected', 'new'].filter((name) => item.classList.contains(name) || link.classList.contains(name))
    const attributes = (link.getAttribute('hreflang') ? ['lang', 'hreflang', 'title'] : [])
      .filter((name) => link.getAttribute(name))
      .map((name) => ` ${name}="${escapeHtmlAttribute(link.getAttribute(name))}"`)
      .join('')
    return `<li${classes.length ? ` class="${classes.join(' ')}"` : ''}><a href="${escapeHtmlAttribute(link.getAttribute('href'))}"${attributes}>${link.innerHTML}</a></li>`
  }

  function rewriteWikimediaUrls(html) {
    // replace upload.wikimedia.org with /media
    const upload_wikimedia_regx = /((https:|http:|)\/\/?upload\.wikimedia\.org)/gm
    html = html.replace(upload_wikimedia_regx, '/media')

    // replace thumb.wikimedia.org with /media/thumb_wikimedia_org
    const thumb_wikimedia_regx = /((https:|http:|)\/\/?thumb\.wikimedia\.org)/gm
    html = html.replace(thumb_wikimedia_regx, '/media/thumb_wikimedia_org')

    // replace maps.wikimedia.org with /media/maps_wikimedia_org
    const maps_wikimedia_regx = /((https:|http:|)\/\/?maps\.wikimedia\.org)/gm
    html = html.replace(maps_wikimedia_regx, '/media/maps_wikimedia_org')

    // replace wikimedia.org with /media
    const wikimedia_regex = /((https:|http:|)\/\/?wikimedia.org)/gm
    html = html.replace(wikimedia_regex, '/media')

    // replace wiki links
    const wiki_href_regx = /(href=\"(https:|http:|)\/\/([A-Za-z.-]+\.)?(wikipedia\.org|wikimedia\.org|wikidata\.org|mediawiki\.org))/gm
    return html.replace(wiki_href_regx, 'href="')
  }

  this.applyUserMods = (data, theme) => {
    /**
    * Apply the visitor's theme to a rendered page. Pages are cached with the
    * automatic theme; the class names are the ones Wikipedia itself uses, so
    * the dark mode rules that templates ship with their content apply too.
    */
    const dracula = ['dracula-light', 'dracula-dark', 'dracula-auto'].includes(theme)
    const mode = theme === 'white' || theme === 'dracula-light' ? 'day'
      : theme === 'dark' || theme === 'dracula-dark' ? 'night' : 'os'
    return data.replace(/(<html\b[^>]*\bclass="[^"]*)skin-theme-clientpref-[a-z]+/i,
      `$1skin-theme-clientpref-${mode}${dracula ? ' skin-theme-dracula' : ''}`)
  }

  this.setWikiPageCacheHeaders = (req, res) => {
    // The theme and the default language come from cookies.
    res.setHeader('Vary', 'Cookie')

    // Preference query parameters also set cookies. Never let that transitional
    // response enter a shared cache; the following cookie-only request can be.
    if(req.query && (req.query.theme !== undefined || req.query.default_lang !== undefined)) {
      res.setHeader('Cache-Control', 'private, no-store')
      return
    }

    const configuredTtl = Number.parseInt(config.setexs && config.setexs.wikipage, 10)
    const sharedTtl = Number.isFinite(configuredTtl) && configuredTtl >= 0 ? configuredTtl : 3600
    res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${sharedTtl}`)
  }

  this.processHtml = async (data, url, params, lang, cookies = {}, csrfToken = '') => {
    if(this.validHtml(data.html)) {
      url = encodeURI(url)
      if(params) {
        url = `${url}?${params}`
      }

      const root = parser.parse(data.html)

      // Nothing from Wikipedia may run or load on its own.
      for(const element of root.querySelectorAll('script, iframe, object, embed, base, link, meta, .mw-editsection')) {
        element.remove()
      }

      // Keep Wikipedia navigation on Wikiless and preserve the selected
      // language. Wikipedia may emit either root-relative links or absolute
      // links to the current language subdomain.
      const linkedIds = new Set()
      let links = root.querySelectorAll('a, area')
      for(let i = 0; i < links.length; i++) {
        let href = links[i].getAttribute('href')
        if(href && href.startsWith('#')) {
          linkedIds.add(href.slice(1))
        }
        const localHref = localWikipediaHref.call(this, href, lang)
        if(localHref) {
          links[i].setAttribute('href', localHref)
        }
      }

      const elements = root.querySelectorAll('*')
      for(let i = 0; i < elements.length; i++) {
        const attributes = elements[i].attributes || {}
        const attrs = Object.keys(attributes)
        for(let j = 0; j < attrs.length; j++) {
          const name = attrs[j].toLowerCase()
          // JavaScript event handlers, data only Wikipedia's editors use, and
          // the ids Wikipedia numbers every element with.
          if(/^on/.test(name) || editorAttributes.has(name) || (name === 'id' && generatedId.test(attributes[attrs[j]]) && !linkedIds.has(attributes[attrs[j]]))) {
            elements[i].removeAttribute(attrs[j])
          }
        }
      }

      // add the lang query param to forms
      let forms = root.querySelectorAll('form')
      for(let i = 0; i < forms.length; i++) {
        forms[i].insertAdjacentHTML('afterbegin', `<input type="hidden" name="lang" value="${lang}">`)
        if(csrfToken) {
          forms[i].insertAdjacentHTML('afterbegin', `<input type="hidden" name="_csrf" value="${csrfToken}">`)
        }
      }

      // Only the page itself is taken from Wikipedia's markup. Its sidebars,
      // banners, toolbars and footer are left behind.
      const upstreamHtml = root.querySelector('html')
      const upstreamBody = root.querySelector('body')
      const heading = root.querySelector('#firstHeading')
      const content = root.querySelector('#bodyContent') || upstreamBody || root

      for(const element of content.querySelectorAll('#jump-to-nav, .mw-jump-link, .printfooter')) {
        element.remove()
      }

      let tocHtml = ''
      const toc = content.querySelector('#toc')
      const tocList = toc && toc.querySelector('ul')
      if(tocList) {
        const tocLabel = toc.querySelector('#mw-toc-heading')
        tocHtml = `<nav class="wl-toc" aria-labelledby="wl-toc-label"><input type="checkbox" id="wl-toc-toggle" class="wl-toc-toggle"><label for="wl-toc-toggle" id="wl-toc-label">${tocLabel ? tocLabel.innerHTML : 'Contents'}</label>${tocList.toString()}</nav>`
        toc.remove()
      }

      // Wide tables scroll on their own instead of widening the page. Floated
      // tables are left alone, a wrapper would stop text flowing around them.
      for(const table of content.querySelectorAll('table.wikitable')) {
        const floated = /\b(float-?(left|right)|t(left|right)|infobox)\b/.test(table.getAttribute('class') || '') || /float\s*:/i.test(table.getAttribute('style') || '')
        if(!floated && table.parentNode) {
          const wrapper = parser.parse('<div class="wl-table"></div>').firstChild
          table.replaceWith(wrapper)
          wrapper.appendChild(table)
        }
      }

      const pageTabs = root.querySelectorAll('#p-associated-pages li').map(linkItemHtml).join('')
      const viewTabs = root.querySelectorAll('#ca-view, #ca-history, #coll-download-as-rl').map(linkItemHtml).join('')
      const tabsHtml = pageTabs || viewTabs
        ? `<nav class="wl-tabs"><ul>${pageTabs}</ul><ul>${viewTabs}</ul></nav>`
        : ''

      let menusHtml = ''
      const variants = root.querySelectorAll('#p-variants li').map(linkItemHtml).filter(Boolean)
      if(variants.length) {
        const variantsLabel = root.querySelector('#p-variants-label')
        menusHtml += menuHtml('wl-variants', variantsLabel ? escapeHtmlAttribute(variantsLabel.text.trim()) : 'Variants', 0, variants)
      }
      const languages = root.querySelectorAll('#p-lang li.interlanguage-link').map(linkItemHtml).filter(Boolean)
      if(languages.length) {
        const languagesLabel = root.querySelector('#p-lang-label')
        menusHtml += menuHtml('wl-languages', languagesLabel ? escapeHtmlAttribute(languagesLabel.text.trim()) : 'Languages', languages.length, languages)
      }

      const titleHtml = heading || menusHtml
        ? `<header class="wl-titlebar">${heading ? rewriteWikimediaUrls(heading.toString()) : ''}${menusHtml}</header>`
        : ''

      // The licence notice has to stay. Its links are left untouched, they
      // point to the Wikimedia Foundation rather than to a wiki page.
      const footerHtml = ['#footer-info-lastmod', '#footer-info-copyright']
        .map((selector) => root.querySelector(selector))
        .filter(Boolean)
        .map((element) => `<p>${element.innerHTML.trim()}</p>`)
        .join('')

      const searchInput = root.querySelector('#searchInput')
      const title = root.querySelector('title')
      const bodyClass = ((upstreamBody && upstreamBody.getAttribute('class')) || '')
        .split(/\s+/)
        .filter((name) => name && name !== 'skin-vector-legacy')
        // Templates ship their small-screen and dark mode rules for the
        // current responsive Wikipedia skin.
        .concat('skin-vector-2022', 'skin--responsive')
        .join(' ')

      data.html = renderDocument({
        title: title ? title.text : 'Wikiless',
        lang,
        htmlLang: (upstreamHtml && upstreamHtml.getAttribute('lang')) || lang,
        dir: upstreamHtml && upstreamHtml.getAttribute('dir'),
        bodyClass,
        searchLabel: (searchInput && searchInput.getAttribute('placeholder')) || undefined,
        wikipediaUrl: wikipediaPageUrl.call(this, lang, url),
        backPath: url.split('wikipedia.org')[1] || '/',
        head: `<link rel="canonical" href="${escapeHtmlAttribute(wikipediaPageUrl.call(this, lang, url))}">\n`,
        main: `<main id="content" class="wl-main mw-body${tocHtml ? ' wl-has-toc' : ''}">
${titleHtml}
${tabsHtml}
${tocHtml}
<div id="bodyContent" class="wl-content">${rewriteWikimediaUrls(content.innerHTML)}</div>
</main>`,
        footer: footerHtml
      })

      try {
        if(redis.isOpen === false) {
          await redis.connect()
        }
        await redis.setEx(data.cacheKey || data.url, config.setexs.wikipage, data.html)
        return { success: true, html: data.html }
      } catch(error) {
        console.log(`Error setting the ${url} key to Redis. Error: ${error}`)
        return { success: false, reason: 'SERVER_ERROR_REDIS_SET' }
      }
    }

    console.log('Invalid wiki_html.')
    return { success: false, reason: 'INVALID_HTML' }
  }

  this.proxyMedia = async (req, wiki_domain='', options = {}) => {
    const requestPath = mediaRequestPath(req)
    let params = mediaRequestSearch(req)
    if(!params) {
      const queryParams = new URLSearchParams(req.query).toString()
      params = queryParams ? `?${queryParams}` : ''
    }

    let path = ''
    let domain = 'upload.wikimedia.org'
    let wikimedia_path = ''
    switch (wiki_domain) {
      case 'maps.wikimedia.org':
        path = normalizeMediaPathFromRequest(requestPath.split('/media/maps_wikimedia_org')[1], encodeMapPathSegment)
        if(!path) return { success: false, reason: 'INVALID_MEDIA_PATH' }
        domain = 'maps.wikimedia.org'
        wikimedia_path = path.urlPath + params
        path = path.filePath
        break;
      case 'thumb.wikimedia.org':
        path = normalizeMediaPathFromRequest(requestPath.split('/media/thumb_wikimedia_org')[1])
        if(!path) return { success: false, reason: 'INVALID_MEDIA_PATH' }
        domain = 'thumb.wikimedia.org'
        params = removeTrackingParameters(params)
        wikimedia_path = path.urlPath + params
        path = path.filePath
        break;
      case '/api/rest_v1/page/pdf':
        // Becomes part of the upstream hostname, so it has to be a known edition.
        const lang = this.mapToWikiSubdomain(this.getLang(req))
        const pdfPath = normalizeMediaPathFromRequest(`/api/${lang}${wiki_domain}/${req.params.page}`)
        if(!pdfPath) return { success: false, reason: 'INVALID_MEDIA_PATH' }
        domain = `${lang}.wikipedia.org`
        wikimedia_path = `/api/rest_v1/page/pdf/${encodeURIComponent(req.params.page)}`
        path = pdfPath.filePath
        break;
      case 'wikimedia.org/api/rest_v1/media':
        path = normalizeMediaPathFromRequest(requestPath.split('/media/api')[1])
        if(!path) return { success: false, reason: 'INVALID_MEDIA_PATH' }
        domain = 'wikimedia.org'
        wikimedia_path = `/api${path.urlPath}${params}`
        path = path.filePath
        break;
      default:
        path = normalizeMediaPathFromRequest(requestPath.split('/media')[1])
        if(!path) return { success: false, reason: 'INVALID_MEDIA_PATH' }
        wikimedia_path = path.urlPath + params
        path = path.filePath
    }
    const url = new URL(`https://${domain}${wikimedia_path}`)
    const file = await this.saveFile(url, path, req, options)

    if(file.success === true) {
      return { success: true, path: file.path }
    }
    return file
  }

  // True when the requested media can be served without contacting Wikimedia.
  this.isMediaCached = async (req, wiki_domain='') => {
    const media = await this.proxyMedia(req, wiki_domain, { cachedOnly: true })
    return media.success === true
  }

  this.saveFile = async (url, file_path, req = null, { cachedOnly = false } = {}) => {
    if(!this.validMediaUrl(url)) {
      return { success: false, reason: 'INVALID_MEDIA_URL' }
    }

    const media_path = mediaRootForUrl(url)
    const fetchMediaFilePath = normalizeMediaPathFromRequest(
      file_path,
      url.hostname === 'maps.wikimedia.org' ? encodeMapPathSegment : encodeMediaPathSegment
    )
    const cacheMediaFilePath = normalizeMediaPathFromRequest(mediaCachePathForUrl(url, file_path))
    if(!fetchMediaFilePath || !cacheMediaFilePath) {
      return { success: false, reason: 'INVALID_MEDIA_PATH' }
    }
    const fetch_url = mediaFetchUrlForUrl(url, fetchMediaFilePath)

    const relativePath = cacheMediaFilePath.filePath.replace(/^[/\\]+/, '')
    const path_with_filename = path.resolve(media_path, relativePath)
    const relative = path.relative(media_path, path_with_filename)
    if(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      return { success: false, reason: 'INVALID_MEDIA_PATH' }
    }
    const options = await gotOptionsForUrl(url, { headers: mediaRequestHeaders.call(this, url, req) })

    try {
      const stats = await fs.stat(path_with_filename)
      if(stats.size > 0) {
        return { success: true, path: path_with_filename }
      }
      await fs.unlink(path_with_filename)
    } catch(err) {
      if(err.code !== 'ENOENT') {
        return { success: false, reason: 'STAT_FAILED' }
      }
    }

    if(cachedOnly) {
      return { success: false, reason: 'NOT_CACHED' }
    }

    if(wikipediaBackoffUntil > Date.now()) {
      return {
        success: false,
        reason: 'INVALID_HTTP_RESPONSE: 429',
        statusCode: 429,
        retryAfter: backoffSeconds()
      }
    }

    let download = mediaDownloads.get(path_with_filename)
    if(!download) {
      download = downloadMediaFile(fetch_url, options, path_with_filename)
        .finally(() => mediaDownloads.delete(path_with_filename))
      mediaDownloads.set(path_with_filename, download)
    }
    return download
  }

  async function downloadMediaFile(fetch_url, options, path_with_filename) {
    const path_without_filename = path.dirname(path_with_filename)
    const temp_path = `${path_with_filename}.download`

    if (!_got) {
      const mod = await import('got');
      _got = mod.default;
    }

    try {
      await fs.mkdir(path_without_filename, { recursive: true })
    } catch(err) {
      return { success: false, reason: 'MKDIR_FAILED' }
    }

    try {
      await fs.rm(temp_path, { force: true })
      await pipeline(
        _got.stream(fetch_url, options),
        createWriteStream(temp_path)
      )
      const stats = await fs.stat(temp_path)
      if(stats.size === 0) {
        await fs.rm(temp_path, { force: true })
        return { success: false, reason: 'SAVEFILE_EMPTY' }
      }
      await fs.rename(temp_path, path_with_filename)
    } catch(err) {
      await fs.rm(temp_path, { force: true }).catch(() => {})
      const status = err.response?.statusCode
      const retryAfterHeader = err.response?.headers?.['retry-after']
      let retryAfter

      if(status === 429) {
        const now = Date.now()
        const delay = retryAfterMilliseconds(retryAfterHeader, now) ?? 30_000
        wikipediaBackoffUntil = Math.max(wikipediaBackoffUntil, now + delay)
        retryAfter = backoffSeconds(now)
      }

      console.log(
        'Error while saving %s: status=%s code=%s retry-after=%s',
        path_with_filename,
        status ?? 'NO_RESPONSE',
        err.code ?? err.message,
        retryAfterHeader ?? 'none'
      )
      if(status === 429) {
        return {
          success: false,
          reason: 'INVALID_HTTP_RESPONSE: 429',
          statusCode: 429,
          retryAfter
        }
      }
      return { success: false, reason: 'SAVEFILE_ERROR' }
    }

    return { success: true, path: path_with_filename }
  }

  this.handleWikiPage = async (req, res, prefix) => {
    let lang = this.getLang(req)

    if(lang) {
      if(Array.isArray(lang)) {
        lang = lang[0]
      } else {
        lang = lang.split('?')[0]
      }
    }

    if(!this.validLang(lang)) {
      return res.status(500).send('invalid lang')
    }

    let url = ''
    let page = ''
    let sub_page = ''

    switch (prefix) {
      case '/wiki/':
        let wiki = 'wiki'
        page = req.params.page || ''
        sub_page = req.params.sub_page || ''
        if(sub_page) {
          sub_page = `/${sub_page}`
        }

        // Ensure the language is mapped to the correct subdomain
        url = `https://${this.mapToWikiSubdomain(lang)}.wikipedia.org/${wiki}/${page}${sub_page}`
        break
      case '/w/':
        let file = req.params.file
        url = `https://${this.mapToWikiSubdomain(lang)}.wikipedia.org/w/${file}`
        break
      case '/wiki/Map':
        page = 'Special:Map'
        sub_page = req.params['0'] || ''
        url = `https://${this.mapToWikiSubdomain(lang)}.wikipedia.org/wiki/${page}/${sub_page}`
        break
      case '/':
        // Ensure the root path redirects to the correct language homepage
        url = `https://${this.mapToWikiSubdomain(lang)}.wikipedia.org/`
        break
    }

    const params = new URLSearchParams(req.query)
    // wikipedia doesn't support 'lang' parameter
    params.delete('lang')
    // set skin
    params.set('useskin', 'vector')
    const up_params = params.toString()
    const result = await this.download(url, up_params)

    if(result.success !== true) {
      if(result.reason === 'REDIRECT' && result.url) {
        url = result.url.split('wikipedia.org')[1]
        let prefix = ''

        if(url) {
          if(url.startsWith('/w/')) {
            prefix = '/w/'
          } else if(url.startsWith('/wiki/')) {
            prefix = '/wiki/'
          } else if(url.startsWith('/api/rest_v1/page/pdf/')) {
            let page = result.url.split('/').slice(-1)[0]
            let lang_code = result.url.split('.wikipedia.org')[0].split('//')[1]
            return res.redirect(`/api/rest_v1/page/pdf/${page}/?lang=${lang_code}`)
          }

        }

        if(prefix) {
          let redirect_to = `${prefix}${result.url.split(prefix)[1]}`
          const redirectUrl = new URL(redirect_to, 'https://wikiless.local')
          redirectUrl.searchParams.set('lang', lang)
          redirect_to = `${redirectUrl.pathname}${redirectUrl.search}${redirectUrl.hash}`
          return res.redirect(redirect_to)
        }
        return res.redirect(`/?lang=${lang}`)
      }

      if(result.retryAfter) {
        res.setHeader('Retry-After', String(result.retryAfter))
      }
      const statusCode = Number.isInteger(result.statusCode) && result.statusCode >= 400 && result.statusCode <= 599
        ? result.statusCode
        : 502
      return res.status(statusCode).send(result.reason)
    }

    if(result.processed === true) {
      this.setWikiPageCacheHeaders(req, res)
      return res.send(this.applyUserMods(result.html, req.cookies.theme))
    }

    // wikiless params
    const down_params = new URLSearchParams(req.query).toString()
    const csrfToken = typeof req.csrfToken === 'function' ? req.csrfToken() : ''
    const process_html = await this.processHtml(result, url, down_params, lang, req.cookies, csrfToken)
    if(process_html.success === true) {
      this.setWikiPageCacheHeaders(req, res)
      return res.send(this.applyUserMods(process_html.html.toString(), req.cookies.theme))
    }
    return res.status(500).send(process_html.reason)
  }

  this.mapToWikiSubdomain = (lang) => {
    if(!lang) return config.default_lang
    return String(lang).toLowerCase()
  }

  this.validLang = (lang, return_langs=false) => {
    // Comprehensive list of Wikimedia-supported language codes including variants.
    const valid_langs = [
      'aa','ab','ace','ady','af','ak','als','alt','am','ami','an','ang','ann','anp','ar','arc','arn','aro','ary','arz','as','ast','atj','av','avk','awa','ay','az','azb',
      'ba','ban','bar','bat-smg','bbc','bcl','bdr','be','be-tarask','bew','bg','bh','bho','bi','bjn','blk','bm','bn','bo','bol','bpy','br','bs','btm','bug','bxr','ca','cbk-zam','cdo','ce','ceb',
      'ch','chr','chy','ckb','co','cr','crh','cs','csb','cu','cv','cy','da','dag','de','dga','din','diq','dsb','dtp','dty','dv','dz','ee','el','eml','en','eo','es','et','eu',
      'ext','fa','fat','ff','fi','fiu-vro','fj','fo','fon','fr','frp','frr','fur','fy','ga','gag','gan','gcr','gd','gl','glk','gn','gom','gor','got','gpe','gu','guc','gur','guw','gv',
      'ha','hak','haw','he','hi','hif','hr','hsb','ht','hu','hy','hyw','ia','iba','id','ie','ig','igl','ik','ilo','inh','io','is','isv','it','iu','ja','jam','jbo','jv',
      'ka','kaa','kab','kai','kaj','kbd','kbp','kcg','kg','kge','ki','kk','kl','km','kn','knc','ko','koi','krc','ks','ksh','ku','kus','kv','kw','ky','la','lad','lb','lbe','lez','lfn','lg',
      'li','lij','lld','lmo','ln','lo','lt','ltg','lv','mad','mag','mai','map-bms','mdf','mg','mhr','mi','min','mk','ml','mn','mni','mnw','mos','mr','mrj','ms','mt','mwl','my','myv','mzn',
      'na','nah','nap','nds','nds-nl','ne','new','ng','nia','nl','nn','no','nov','nqo','nr','nrm','nso','nup','nv','ny','oc','olo','om','or','os','pa','pag','pam','pap',
      'pcd','pcm','pdc','pfl','pi','pih','pl','pms','pnb','pnt','ppl','ps','pt','pwn','qu','rki','rm','rmy','rn','ro','roa-rup','roa-tara','rsk','ru','rue','rw','sa','sah','sat','sc','scn','sco',
      'sd','se','sg','sh','shi','shn','si','simple','sk','skr','sl','sm','smn','sn','so','sq','sr','srn','ss','st','stq','su','sv','sw','syl','szl','szy','ta','tay','tcy','tdd','te',
      'tet','tg','th','ti','tig','tk','tl','tly','tn','to','tok','tpi','tr','trv','ts','tt','tum','tw','ty','tyv','udm','ug','uk','ur','uz','ve','vec','vep','vi','vls','vo','wa',
      'war','wo','wuu','xal','xh','xmf','yi','yo','za','zea','zgh','zh','zh-classical','zh-min-nan','zh-yue','zu',]

    if(return_langs) {
      return valid_langs
    }

    return valid_langs.includes(lang)
  }

  this.validHtml = (html) => {
    if (!html) return false;
    try {
      // Attempt to parse the HTML, but don't fail on minor issues
      const parsed = parser.parse(html);
      // Additional check for valid structure if needed
      if (parsed && parsed.childNodes.length > 0) {
        return true;
      }
      return false;
    } catch (err) {
      console.error('HTML validation error:', err);
      return false;
    }
  }

  // Find language code by its display name (reverse of getLanguageDisplayName)
  this.findLangCodeByDisplayName = (name) => {
    if(!name) return null
    const lower = String(name).toLowerCase()
    const langs = this.validLang('', true)
    for(let i = 0; i < langs.length; i++) {
      const dn = String(this.getLanguageDisplayName(langs[i])).toLowerCase()
      if(dn === lower) return langs[i]
    }
    return null
  }

  this.getLang = (req=false) => {
    if(!req) {
      return config.default_lang
    }

    // check query param first
    if(req.query && req.query.lang) {
      const q = String(req.query.lang).toLowerCase()
      if(this.validLang(q)) return q
      const mapped = this.findLangCodeByDisplayName(q)
      if(mapped) return mapped
      return config.default_lang
    }

    // then cookies
    if(req.cookies && req.cookies.default_lang) {
      const c = String(req.cookies.default_lang).toLowerCase()
      if(this.validLang(c)) return c
      const mapped = this.findLangCodeByDisplayName(c)
      if(mapped) return mapped
    }

    return config.default_lang
  }
  
  const languageDisplayNames = new Map()

  // Return the language name in its own locale when possible (e.g. 'zh' -> '中文')
  this.getLanguageDisplayName = (code) => {
    if(!code) return code

    // Creating Intl.DisplayNames is slow, and every unknown `lang` value and
    // every preferences page looks up the name of all editions.
    if(!languageDisplayNames.has(code)) {
      const name = languageDisplayName(code)
      if(!this.validLang(code)) return name
      languageDisplayNames.set(code, name)
    }
    return languageDisplayNames.get(code)
  }

  function languageDisplayName(code) {
    // special mapping for Chinese variants as requested
    const specialMap = {
      'zh': '中文',
      'zh-classical': '文言文',
      'zh-min-nan': '閩南語',
      'zh-yue': '粵語'
    }

    if(specialMap[code]) return specialMap[code]

    try {
      // Use base language (before '-') as locale for DisplayNames
      const base = code.split('-')[0]
      if(typeof Intl !== 'undefined' && Intl.DisplayNames) {
        const dn = new Intl.DisplayNames([base], { type: 'language' })
        const name = dn.of(base)
        if(name) return name
      }
    } catch (e) {
      // fall through to return code
    }
    return code
  }

  this.preferencesPage = (req, res) => {
    const { default_lang, theme } = req.cookies
    let lang_select = '<select id="default_lang" name="default_lang">'
    const valid_langs = this.validLang('', true)

    for(let i = 0; i < valid_langs.length; i++) {
      let selected = ''
      if(valid_langs[i] === default_lang) {
        selected = 'selected'
      }
      
      const displayName = this.getLanguageDisplayName(valid_langs[i])
      lang_select += `<option value="${valid_langs[i]}" ${selected}>${displayName}</option>`
    }

    lang_select += '</select>'

    const back = encodeURIComponent((req.query && req.query.back) || '/')
    const csrfToken = typeof req.csrfToken === 'function' ? req.csrfToken() : ''
    const csrfInput = csrfToken ? `<input type="hidden" name="_csrf" value="${csrfToken}">` : ''

    const main = `<main id="content" class="wl-main wl-narrow">
<header class="wl-titlebar"><h1>Preferences</h1></header>
<form id="preferences" class="wl-form" method="POST" action="/preferences?back=${back}">
${csrfInput}
<div class="wl-field">
<label for="theme">Theme</label>
<select id="theme" name="theme">
<option value="" ${(!['white', 'dark', 'dracula-light', 'dracula-dark', 'dracula-auto'].includes(theme) ? 'selected' : '')}>Automatic</option>
<option value="white" ${(theme === 'white' ? 'selected' : '')}>Light</option>
<option value="dark" ${(theme === 'dark' ? 'selected' : '')}>Dark</option>
<option value="dracula-auto" ${(theme === 'dracula-auto' ? 'selected' : '')}>Dracula - Automatic</option>
<option value="dracula-light" ${(theme === 'dracula-light' ? 'selected' : '')}>Dracula - Light</option>
<option value="dracula-dark" ${(theme === 'dracula-dark' ? 'selected' : '')}>Dracula - Dark</option>
</select>
<p class="wl-hint">Automatic follows the light or dark setting of your browser or device.</p>
</div>
<div class="wl-field">
<label for="default_lang">Default language</label>
${lang_select}
<p class="wl-hint">Used when a page is opened without a language in its address.</p>
</div>
<p class="wl-hint">Preferences are stored in cookies in your browser and contain no personal information.</p>
<button type="submit">Save preferences</button>
</form>
</main>`

    return this.applyUserMods(renderDocument({
      title: `Preferences - ${config.instance_name || 'Wikiless'}`,
      lang: this.getLang(req),
      backPath: (req.query && req.query.back) || '/',
      main
    }), theme)
  }

  this.aboutPage = async (req) => {
    const aboutFile = config.about_file ? path.resolve(config.about_file) : path.join(__dirname, '../static/about.html')
    const source = parser.parse(await fs.readFile(aboutFile, 'utf8'))
    const title = source.querySelector('title')
    const body = source.querySelector('body')
    const head = source.querySelectorAll('head meta[name]')
      .filter((meta) => meta.getAttribute('name') !== 'viewport')
      .map((meta) => `${meta.toString()}\n`)
      .join('')
    let content = body ? body.innerHTML : source.toString()

    if(!config.about_file) {
      const links = [
        ['Services', config.services_url],
        ['Donate', config.donation_url],
        ['Forum', config.forum_url]
      ].filter(([, url]) => url)
        .map(([label, url]) => `<p><a href="${escapeHtmlAttribute(url)}">${label}</a></p>`)
        .join('\n')
      content += `${config.operator_name ? `<h2>${escapeHtmlAttribute(config.operator_name)}</h2>` : ''}
${config.instance_notice ? `<p>${escapeHtmlAttribute(config.instance_notice)}</p>` : ''}
${links}
<h4>Wikiless version</h4><p>${escapeHtmlAttribute(require('../package.json').version)}</p>`
    }

    return this.applyUserMods(renderDocument({
      title: config.about_file && title ? title.text : `About - ${config.instance_name || 'Wikiless'}`,
      lang: this.getLang(req),
      backPath: '/about',
      head,
      main: `<main id="content" class="wl-main wl-narrow"><div class="wl-content wl-about">${content}</div></main>`
    }), req.cookies && req.cookies.theme)
  }

  return this
}
