jest.mock('../wikiless.config', () => ({
  redis_url: 'redis://127.0.0.1:6379',
  redis_password: '',
  https_enabled: false,
  redirect_http_to_https: false,
  trust_proxy: false,
  cert_dir: '',
  domain: 'test.local',
  ssl_port: 0,
  nonssl_port: 0,
  http_addr: '127.0.0.1',
  default_lang: 'en',
  theme: '',
}));

const request = require('supertest');
const app = require('../src/wikiless.js');

describe('GET /health', () => {
  it('should respond with 200', async () => {
    const res = await request(app).get('/health');
    expect(res.statusCode).toBe(200);
  });

  it('serves the stylesheet and icon that every page links to', async () => {
    const page = await request(app).get('/preferences').set('Cookie', 'theme=dark');
    expect(page.statusCode).toBe(200);
    expect(page.text).toContain('class="client-nojs skin-theme-clientpref-night"');

    const assets = page.text.match(/(?:href|src)="(\/(?:wikiless|apple-touch-icon)[^"]+)"/g).map((attribute) => attribute.split('"')[1]);
    expect(assets).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\/wikiless\.css/),
      '/wikiless-favicon.ico',
      '/wikiless-favicon-32.webp',
      '/wikiless-favicon-192.webp',
      '/wikiless-favicon.svg',
      '/apple-touch-icon.png',
    ]));
    // The header shows the vector icon; the .ico is only a fallback for tabs.
    expect(page.text).toContain('<img src="/wikiless-favicon.svg"');
    for(const asset of new Set(assets)) {
      const res = await request(app).get(asset);
      expect(res.statusCode).toBe(200);
    }

    const icon = await request(app).get('/wikiless-favicon.svg');
    expect(icon.headers['content-type']).toMatch(/image\/svg\+xml/);

    const css = await request(app).get('/wikiless.css');
    expect(css.headers['content-type']).toMatch(/text\/css/);
    // Both ways of getting the dark theme must be styled.
    expect(css.text).toContain('html.skin-theme-clientpref-night');
    expect(css.text).toMatch(/prefers-color-scheme: dark\) \{\s*html\.skin-theme-clientpref-os/);
  });

  it('shows the about page in the page shell', async () => {
    const res = await request(app).get('/about');
    expect(res.statusCode).toBe(200);
    expect(res.text).toContain('<link rel="stylesheet" href="/wikiless.css');
    expect(res.text).toContain('<h1>About</h1>');
  });

  it('serves the bundled .well-known policy files', async () => {
    const res = await request(app).get('/.well-known/gpc.json');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toHaveProperty('gpc');
  });

  it('answers request errors without stack traces', async () => {
    // A malformed escape sequence makes the router throw a URIError.
    const res = await request(app).get('/wiki/%E0%A4%A');
    expect(res.statusCode).toBe(400);
    expect(res.text).toBe('Bad Request');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('rejects oversized form bodies', async () => {
    const res = await request(app).post('/preferences').send(`theme=${'a'.repeat(64 * 1024)}`);
    expect(res.statusCode).toBe(413);
    expect(res.text).toBe('Payload Too Large');
  });
});
