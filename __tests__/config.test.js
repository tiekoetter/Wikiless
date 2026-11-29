describe('Proxy configuration', () => {
  const originalTrustProxy = process.env.TRUST_PROXY

  afterEach(() => {
    if(originalTrustProxy === undefined) {
      delete process.env.TRUST_PROXY
    } else {
      process.env.TRUST_PROXY = originalTrustProxy
    }
    jest.resetModules()
  })

  test('trusts the configured inbound reverse proxy by default', () => {
    delete process.env.TRUST_PROXY
    jest.resetModules()

    const config = require('../wikiless.config')

    expect(config.trust_proxy).toBe(true)
    expect(config.trust_proxy_address).toBe(process.env.TRUST_PROXY_ADDRESS || '127.0.0.1')
  })

  test('allows inbound reverse-proxy trust to be disabled', () => {
    process.env.TRUST_PROXY = 'false'
    jest.resetModules()

    expect(require('../wikiless.config').trust_proxy).toBe(false)
  })
})

describe('Cache control configuration', () => {
  const originalCacheControl = process.env.CACHE_CONTROL

  afterEach(() => {
    if(originalCacheControl === undefined) {
      delete process.env.CACHE_CONTROL
    } else {
      process.env.CACHE_CONTROL = originalCacheControl
    }
    jest.resetModules()
  })

  test.each([
    [undefined, true],
    ['true', true],
    ['false', false],
  ])('CACHE_CONTROL=%s sets cache_control to %s', (value, expected) => {
    if(value === undefined) {
      delete process.env.CACHE_CONTROL
    } else {
      process.env.CACHE_CONTROL = value
    }
    jest.resetModules()

    expect(require('../wikiless.config').cache_control).toBe(expected)
  })
})

describe('Redis configuration', () => {
  const original = { REDIS_URL: process.env.REDIS_URL, REDIS_HOST: process.env.REDIS_HOST }

  afterEach(() => {
    for(const [key, value] of Object.entries(original)) {
      if(value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    jest.resetModules()
  })

  test.each([
    [{}, 'redis://wikiless_redis'],
    [{ REDIS_HOST: '127.0.0.1:6379' }, 'redis://127.0.0.1:6379'],
    [{ REDIS_URL: 'redis://cache:6380' }, 'redis://cache:6380'],
    [{ REDIS_URL: 'rediss://cache:6380', REDIS_HOST: 'ignored' }, 'rediss://cache:6380'],
  ])('%j gives a URL the Redis client accepts: %s', (env, expected) => {
    delete process.env.REDIS_URL
    delete process.env.REDIS_HOST
    Object.assign(process.env, env)
    jest.resetModules()

    const { redis_url } = require('../wikiless.config')

    expect(redis_url).toBe(expected)
    expect(() => require('redis').createClient({ url: redis_url })).not.toThrow()
  })
})

describe('Theme configuration', () => {
  const originalTheme = process.env.THEME

  afterEach(() => {
    if(originalTheme === undefined) {
      delete process.env.THEME
    } else {
      process.env.THEME = originalTheme
    }
    jest.resetModules()
  })

  test('follows the visitor\'s browser unless a theme is configured', () => {
    delete process.env.THEME
    jest.resetModules()
    expect(require('../wikiless.config').theme).toBe('')

    process.env.THEME = 'dark'
    jest.resetModules()
    expect(require('../wikiless.config').theme).toBe('dark')
  })
})
