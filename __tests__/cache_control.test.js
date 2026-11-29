const path = require('path');

describe('cache_control', () => {
  const mediaDir = path.join(__dirname, '../media');
  const dirent = (name, isDirectory) => ({ name, isDirectory: () => isDirectory });
  let readdir, rm;

  function loadCacheControl(config) {
    jest.doMock('fs', () => ({ promises: { readdir, rm } }));
    jest.doMock('../wikiless.config', () => config);
    return require('../src/cache_control');
  }

  // deleteStatic() is async and not awaited by its callers.
  async function flush() {
    for(let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    readdir = jest.fn().mockResolvedValue([
      dirent('wikipedia', true),
      dirent('thumb_wikimedia_org', true),
      dirent('map.png', false),
      dirent('.gitignore', false),
    ]);
    rm = jest.fn().mockResolvedValue();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('removeCacheFiles() does nothing when cache control is disabled', async () => {
    loadCacheControl({ cache_control: false }).removeCacheFiles();
    await flush();

    expect(readdir).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('removeCacheFiles() clears every cache directory but keeps bundled files', async () => {
    loadCacheControl({ cache_control: true, cache_control_interval: 0 }).removeCacheFiles();
    await flush();

    expect(readdir).toHaveBeenCalledWith(mediaDir, { withFileTypes: true });
    expect(rm.mock.calls).toEqual([
      [path.join(mediaDir, 'wikipedia'), { recursive: true, force: true }],
      [path.join(mediaDir, 'thumb_wikimedia_org'), { recursive: true, force: true }],
    ]);

    // An invalid interval falls back to 24 hours.
    jest.advanceTimersByTime(1000 * 60 * 60 * 24 - 1);
    await flush();
    expect(readdir).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    await flush();
    expect(readdir).toHaveBeenCalledTimes(2);
  });

  test('removeCacheFiles() caps intervals that setInterval() cannot represent', async () => {
    // 30 days overflows the 32-bit timer delay, which Node turns into 1 ms.
    loadCacheControl({ cache_control: true, cache_control_interval: '720' }).removeCacheFiles();
    await flush();
    expect(readdir).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1000);
    await flush();
    expect(readdir).toHaveBeenCalledTimes(1);
  });

  test('removeCacheFiles() survives a failing cleanup', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    readdir.mockRejectedValueOnce(new Error('EACCES'));
    loadCacheControl({ cache_control: true, cache_control_interval: 24 }).removeCacheFiles();
    await flush();

    expect(rm).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
  });
});
