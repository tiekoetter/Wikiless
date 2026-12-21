const config = require('../wikiless.config')
const compression = require('compression')
const path = require('path')
const express = require('express')
const cookieParser = require('cookie-parser')
const lusca = require('lusca')
const crypto = require('crypto')
const fs = require('fs')
const app = express()
app.disable('x-powered-by')
const r = require('redis')
const bodyParser = require('body-parser')

// Health endpoint
app.get('/health', (req, res) => res.sendStatus(200));

const redis = (() => {
  const socketPath = config.redis_socket || (config.redis_url.startsWith('/') ? config.redis_url : '')
  let redisUrl = config.redis_url
  if(!socketPath && config.redis_database !== undefined) {
    // node-redis gives the URL database precedence over the database option.
    const url = new URL(redisUrl)
    url.pathname = `/${config.redis_database}`
    redisUrl = url.href
  }
  const redisOptions = {
    ...(socketPath ? { socket: { path: socketPath } } : { url: redisUrl }),
    password: config.redis_password,
    ...(config.redis_database === undefined ? {} : { database: config.redis_database })
  }

  const client = r.createClient(redisOptions)
  client.on('error', (error) => {
    if(error) {
      console.error(`Redis error: ${error}`)
    }
  })
  return client
})()

const utils = require('./utils.js')(redis)

let https = null
if(config.https_enabled) {
  const privateKey = fs.readFileSync(`${config.cert_dir}/privkey.pem`, 'utf8')
  const certificate = fs.readFileSync(`${config.cert_dir}/cert.pem`, 'utf8')
  const ca = fs.readFileSync(`${config.cert_dir}/fullchain.pem`, 'utf8')
  const credentials = {
	  key: privateKey,
	  cert: certificate,
	  ca
  }
  https = require('https').Server(credentials, app)
  global.protocol = 'https://'
} else {
  global.protocol = 'http://'
}

const http = require('http').Server(app)
const csrfSecret = crypto.randomBytes(32)

const csrfTokenImpl = {
  create() {
    const salt = crypto.randomBytes(16).toString('hex')
    const digest = crypto.createHmac('sha256', csrfSecret).update(salt).digest('hex')
    const token = `${salt}.${digest}`

    return {
      token,
      validate(req, value) {
        if(typeof value !== 'string') {
          return false
        }

        const [valueSalt, valueDigest] = value.split('.')
        if(!valueSalt || !valueDigest) {
          return false
        }

        const expected = crypto.createHmac('sha256', csrfSecret).update(valueSalt).digest('hex')
        const actualBuffer = Buffer.from(valueDigest, 'hex')
        const expectedBuffer = Buffer.from(expected, 'hex')
        return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer)
      }
    }
  }
}

app.use((req, res, next) => {
  // set CSP rules and other headers to every request
  res.set({
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; font-src 'self' data:; img-src 'self' data:; object-src 'none'; script-src 'none'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; " + (config.https_enabled ? 'upgrade-insecure-requests;' : '') + " block-all-mixed-content;",
    'Referrer-Policy': 'no-referrer',
    ...(config.https_enabled ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    'X-Content-Type-Options': 'nosniff',
    'X-DNS-Prefetch-Control': 'off',
    'X-Download-Options': 'noopen',
    'X-Frame-Options': 'DENY',
    'X-Permitted-Cross-Domain-Policies': 'none',
    'X-XSS-Protection': '1; mode=block'
  })
  next()
})

if(!config.https_enabled && config.redirect_http_to_https) {
  console.error(`Cannot redirect HTTP=>HTTPS while "https_enabled" is false.`)
}

if(config.redirect_http_to_https) {
  app.use((req, res, next) => {
    if(req.secure) {
      next()
    } else {
      res.redirect(`https://${req.headers.host}${req.url}`)
    }
  })
}

app.use(compression())
app.use(cookieParser())
// The only forms are the preferences and "Download as PDF" forms.
app.use(bodyParser.urlencoded({ extended: true, limit: '32kb' }))
app.use(lusca.csrf({ impl: csrfTokenImpl }))
app.get(['/about.html', '/static/about.html'], (req, res) => res.redirect('/about'))
// express.static ignores dot directories, so this one needs its own mount.
app.use('/.well-known', express.static(path.join(__dirname, '../static/.well-known')))
app.use('/static', express.static(path.join(__dirname, '../static')))
app.use(express.static(path.join(__dirname, '../static')))
app.use(express.static(path.join(__dirname, '../media')))

if(config.trust_proxy) {
  app.set('trust proxy', config.trust_proxy_address)
}

require('./routes')(app, utils)

app.use((err, req, res, next) => {
  if(err.statusCode === 403 && /^CSRF token/.test(err.message)) {
    return res.sendStatus(403)
  }
  if(res.headersSent) {
    return next(err)
  }

  // Express would otherwise answer with the stack trace outside production.
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 499 ? err.status : 500
  if(status === 500) {
    console.error('Error while handling %s %s:', req.method, req.originalUrl, err)
  }
  return res.sendStatus(status)
})

const cacheControl = require('./cache_control.js')
cacheControl.removeCacheFiles()

// Export the raw Express app for supertest
module.exports = app;

// Only start servers if called via 'node src/wikiless.js' or 'npm start'
if (require.main === module) {
  if (config.https_enabled) {
    https.listen(config.ssl_port, config.http_addr, () =>
      console.log(
        `Wikiless ${config.domain} running on https://${config.http_addr}:${config.ssl_port}`
      )
    );
  }
  http.listen(config.nonssl_port, config.http_addr, () =>
    console.log(
      `Wikiless ${config.domain} running on http://${config.http_addr}:${config.nonssl_port}`
    )
  );
}
