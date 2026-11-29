module.exports = (app, utils) => {
  const config = require('../wikiless.config')
  const path = require('path')
  const crypto = require('crypto')
  const rateLimit = require('express-rate-limit')
  const {
    customLogos,
    handleWikiPage,
    isMediaCached,
    preferencesPage,
    proxyMedia,
    wikilessFavicon,
    wikilessLogo,
  } = utils

  function mediaWikiDomain(req) {
    if(req.url.startsWith('/media/thumb_wikimedia_org/')) {
      return 'thumb.wikimedia.org'
    }
    if(req.url.startsWith('/media/maps_wikimedia_org/')) {
      return 'maps.wikimedia.org'
    }
    if(req.url.startsWith('/media/api/rest_v1/media')) {
      return 'wikimedia.org/api/rest_v1/media'
    }
    return ''
  }

  // Only uncached media downloads should consume the filesystem/upstream
  // allowance. A single article can reference more images than the limit.
  const filesystemRateLimit = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) => req.url.startsWith('/media') && isMediaCached(req, mediaWikiDomain(req))
  })

  app.get(/^\/media/, filesystemRateLimit)

  const preferenceCookieOptions = {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax'
  }

  // Query strings and form bodies can also carry arrays and objects.
  function preferenceValue(value) {
    if(typeof value !== 'string' || value.length > 64) {
      return null
    }
    return value.toLowerCase()
  }

  app.all(/.*/, (req, res, next) => {
    const themeOverride = preferenceValue(req.query.theme)
    if(themeOverride) {
      req.cookies.theme = themeOverride
      res.cookie('theme', themeOverride, preferenceCookieOptions)
    } else if(!req.cookies.theme && req.cookies.theme !== '') {
      req.cookies.theme = config.theme
    }

    const langOverride = preferenceValue(req.query.default_lang)
    if(langOverride) {
      req.cookies.default_lang = langOverride
      res.cookie('default_lang', langOverride, preferenceCookieOptions)
    } else if(!req.cookies.default_lang) {
      req.cookies.default_lang = config.default_lang
    }

    return next()
  })

  app.get(/.*/, async (req, res, next) => {
    if(req.url.startsWith('/w/load.php')) {
      return res.sendStatus(404)
    }

    if(req.url.startsWith('/media')) {
      const wikiDomain = mediaWikiDomain(req)
      const media = await (wikiDomain ? proxyMedia(req, wikiDomain) : proxyMedia(req))
      let mime = ''

      if(wikiDomain === 'wikimedia.org/api/rest_v1/media' && req.url.includes('render/svg/')) {
        mime = 'image/svg+xml'
      }

      if(media.success === true) {
        if(mime !== '') {
          res.setHeader('Content-Type', mime)
        }

        return res.sendFile(media.path)
      }
      if(media.retryAfter) {
        res.setHeader('Retry-After', String(media.retryAfter))
      }
      return res.sendStatus(mediaFailureStatus(media.reason, media.statusCode))
    }

    if(req.url.startsWith('/static/images/project-logos/') || req.url === '/static/images/mobile/copyright/wikipedia.png' || req.url === '/static/apple-touch/wikipedia.png') {
      return res.sendFile(wikilessLogo())
    }

    if(req.url.startsWith('/static/favicon/wikipedia.ico')) {
      return res.sendFile(wikilessFavicon())
    }

    if(req.url === '/static/images/footer/wikimedia-button.svg') {
      return res.sendFile(path.join(__dirname, '../static/images/footer/wikimedia-button.svg'))
    }

    // custom wikipedia logos for different languages
    if(req.url.startsWith('/static/images/mobile/copyright/')) { 
      let custom_lang = ''
      if(req.url.includes('-en.svg')) {
        custom_lang = 'en'
      }
      if(req.url.includes('-fr.svg')) {
        custom_lang = 'fr'
      }
      if(req.url.includes('-ko.svg')) {
        custom_lang = 'ko'
      }
      if(req.url.includes('-vi.svg')) {
        custom_lang = 'vi'
      }

      const custom_logo = customLogos(req.url, custom_lang)
      if(custom_logo) {
        return res.sendFile(custom_logo)
      }
    }

    return next()
  })

  function mediaFailureStatus(reason, upstreamStatus) {
    if(upstreamStatus === 429) {
      return 429
    }

    switch (reason) {
      case 'INVALID_MEDIA_PATH':
      case 'INVALID_MEDIA_URL':
        return 404
      case 'MKDIR_FAILED':
      case 'STAT_FAILED':
        return 500
      case 'SAVEFILE_EMPTY':
      case 'SAVEFILE_ERROR':
      default:
        return 502
    }
  }

  function md5HashParts(fileName) {
    const normalized = fileName.replace(/ /g, '_')
    const h = crypto.createHash('md5').update(normalized, 'utf8').digest('hex')
    return [h[0], h.slice(0, 2)]
  }

  function redirectFilePage(req, res) {
    const pageName = req.params.page
    if (!pageName || !pageName.startsWith('File:')) {
      return false
    }

    const rawName = pageName.slice('File:'.length)
    const encodedFileName = encodeURIComponent(rawName)
    const [h1, h2] = md5HashParts(rawName)
    const mediaPath = `/media/wikipedia/commons/${h1}/${h2}/${encodedFileName}`
    res.redirect(mediaPath)
    return true
  }


  // Has to be registered before the generic sub-page route below.
  app.get(/^\/wiki\/Special:Map\/(.*)$/, (req, res, next) => {
    return handleWikiPage(req, res, '/wiki/Map')
  })

  // Titles may contain any number of slashes, e.g.
  // /wiki/Wikipedia:Manual_of_Style/Dates_and_numbers/Archive_1
  app.get('/wiki/:page/*sub_page', (req, res) => {
    if (redirectFilePage(req, res)) {
      return
    }
    req.params.sub_page = req.params.sub_page.join('/')
    return handleWikiPage(req, res, '/wiki/')
  })

  app.get('/wiki/:page', (req, res) => {
    if (redirectFilePage(req, res)) {
      return
    }
    return handleWikiPage(req, res, '/wiki/')
  })

  app.get('/w/:file', (req, res, next) => {
    return handleWikiPage(req, res, '/w/')
  })

  app.get('/api/rest_v1/page/pdf/:page', filesystemRateLimit, async (req, res, next) => {
    if(!req.params.page) {
      return res.redirect('/')
    }

    const media = await proxyMedia(req, '/api/rest_v1/page/pdf')

    if(media.success === true) {
      let filename = `${req.params.page}.pdf`
      return res.download(media.path, filename)
    }
    if(media.retryAfter) {
      res.setHeader('Retry-After', String(media.retryAfter))
    }
    return res.sendStatus(mediaFailureStatus(media.reason, media.statusCode))
  })

  // Chinese variant paths such as zh.wikipedia.org/zh-tw/Title select a script
  // variant of the zh edition; they are not language editions of their own.
  const zhVariants = ['zh', 'zh-hans', 'zh-hant', 'zh-cn', 'zh-hk', 'zh-mo', 'zh-my', 'zh-sg', 'zh-tw']

  app.get(/^\/zh(?:-[a-z-]+)?(?:\/|$)/i, (req, res, next) => {
    const [code, ...title] = req.path.split('/').slice(1)
    const variant = code.toLowerCase()
    const query = new URLSearchParams()

    if(zhVariants.includes(variant)) {
      query.set('lang', 'zh')
      if(variant !== 'zh') {
        query.set('variant', variant)
      }
    } else {
      query.set('lang', variant)
    }

    const page = title.join('/')
    return res.redirect(`${page ? `/wiki/${page}` : '/'}?${query}`)
  })

  app.get('/', (req, res, next) => {
    return handleWikiPage(req, res, '/')
  })

  app.get('/about', filesystemRateLimit, (req, res, next) => {
    return res.sendFile(path.join(__dirname, '../static/about.html'))
  })

  app.get('/preferences', (req, res, next) => {
    return res.send(preferencesPage(req, res))
  })

  // Helper to sanitize redirect targets to same-origin internal paths.
  function sanitizeBackRedirect(back) {
    if (typeof back !== 'string') {
      return '/'
    }

    const localOrigin = 'https://wikiless.local'
    let parsed
    try {
      parsed = new URL(back, localOrigin)
    } catch(err) {
      return '/'
    }

    if(parsed.origin !== localOrigin || parsed.pathname.includes('\\')) {
      return '/'
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  }

  app.post('/preferences', (req, res) => {
    const body = req.body || {}
    const theme = preferenceValue(body.theme)
    const default_lang = preferenceValue(body.default_lang)
    const back = sanitizeBackRedirect(req.query.back)

    // An empty theme is the "Auto" choice and has to be stored as well.
    if(theme !== null) {
      res.cookie('theme', theme, preferenceCookieOptions)
    }
    if(default_lang) {
      res.cookie('default_lang', default_lang, preferenceCookieOptions)
    }

    return res.redirect(back)
  })

  app.post(/DownloadAsPdf/, (req, res, next) => {
    const body = req.body || {}
    if(!body.page || typeof body.page !== 'string') {
      return res.redirect('/')
    }

    const query = new URLSearchParams({
      title: 'Special:DownloadAsPdf',
      page: body.page,
      action: 'redirect-to-electron',
      lang: String(body.lang || req.cookies.default_lang || config.default_lang)
    })

    return res.redirect(`/w/index.php?${query}`)
  })
}
