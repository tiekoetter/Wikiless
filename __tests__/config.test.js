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
  const keys = ['REDIS_URL', 'REDIS_HOST', 'REDIS_SOCKET', 'REDIS_DB', 'REDIS_PASSWORD', 'REDIS_AUTH']
  const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))

  beforeEach(() => {
    for(const key of keys) {
      delete process.env[key]
    }
    jest.resetModules()
  })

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

  test('accepts an absolute socket path in REDIS_URL or REDIS_SOCKET', () => {
    process.env.REDIS_URL = '/run/redis/redis.sock'
    process.env.REDIS_SOCKET = '/run/redis/override.sock'
    const config = require('../wikiless.config')
    expect(config.redis_url).toBe('/run/redis/redis.sock')
    expect(config.redis_socket).toBe('/run/redis/override.sock')
  })

  test('leaves the database unset unless requested and supports REDIS_AUTH', () => {
    process.env.REDIS_AUTH = 'auth-password'
    expect(require('../wikiless.config').redis_database).toBeUndefined()
    expect(require('../wikiless.config').redis_password).toBe('auth-password')

    process.env.REDIS_PASSWORD = 'existing-password'
    process.env.REDIS_DB = '3'
    jest.resetModules()
    expect(require('../wikiless.config').redis_password).toBe('existing-password')
    expect(require('../wikiless.config').redis_database).toBe(3)
  })

  test.each(['0', '3'])('parses REDIS_DB=%s as a number', (value) => {
    process.env.REDIS_DB = value
    expect(require('../wikiless.config').redis_database).toBe(Number(value))
  })

  test('treats an empty optional database setting as unset', () => {
    process.env.REDIS_DB = ''
    expect(require('../wikiless.config').redis_database).toBeUndefined()
  })

  test.each(['-1', '1.5', 'abc', '9007199254740992'])('rejects invalid REDIS_DB=%s', (value) => {
    process.env.REDIS_DB = value
    expect(() => require('../wikiless.config')).toThrow('REDIS_DB must be a non-negative integer')
  })
})

describe('Instance branding configuration', () => {
  const keys = ['WIKILESS_INSTANCE_NAME', 'WIKILESS_OPERATOR_NAME', 'WIKILESS_SERVICES_URL',
    'WIKILESS_DONATION_URL', 'WIKILESS_FORUM_URL', 'WIKILESS_INSTANCE_NOTICE', 'WIKILESS_ABOUT_FILE']
  const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))

  beforeEach(() => {
    for(const key of keys) {
      delete process.env[key]
    }
    jest.resetModules()
  })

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

  test('has neutral defaults without operator links or notices', () => {
    expect(require('../wikiless.config')).toMatchObject({
      instance_name: 'Wikiless', operator_name: '', services_url: '',
      donation_url: '', forum_url: '', instance_notice: '', about_file: '',
    })
  })

  test('loads instance settings from the environment', () => {
    Object.assign(process.env, {
      WIKILESS_INSTANCE_NAME: 'Community Wiki',
      WIKILESS_OPERATOR_NAME: 'Community',
      WIKILESS_SERVICES_URL: 'https://example.org/services',
      WIKILESS_DONATION_URL: 'https://example.org/donate',
      WIKILESS_FORUM_URL: 'https://example.org/forum',
      WIKILESS_INSTANCE_NOTICE: 'Scheduled maintenance',
      WIKILESS_ABOUT_FILE: '/etc/wikiless/about.html',
    })
    expect(require('../wikiless.config')).toMatchObject({
      instance_name: 'Community Wiki', operator_name: 'Community',
      services_url: 'https://example.org/services', donation_url: 'https://example.org/donate',
      forum_url: 'https://example.org/forum', instance_notice: 'Scheduled maintenance',
      about_file: '/etc/wikiless/about.html',
    })
  })

  test.each(['javascript:alert(1)', 'data:text/html,test', 'not a URL'])('rejects invalid operator link %s', (url) => {
    process.env.WIKILESS_DONATION_URL = url
    expect(() => require('../wikiless.config')).toThrow()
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
