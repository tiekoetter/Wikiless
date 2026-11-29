const path = require('path')

const mediaDir = path.join(__dirname, '../media')
// setInterval() falls back to a 1 ms delay for anything above this.
const maxIntervalMs = 2 ** 31 - 1

module.exports.removeCacheFiles = function() {
  const config = require('../wikiless.config');

  // Every media cache root is a directory below media/. Top-level files such
  // as map.png are bundled assets and are kept.
  async function deleteStatic() {
    const fs = require('fs').promises;

    try {
      const entries = await fs.readdir(mediaDir, { withFileTypes: true });
      await Promise.all(entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => fs.rm(path.join(mediaDir, entry.name), { recursive: true, force: true })));
      console.log('Cleared cached media files. You can turn this off by setting CACHE_CONTROL=false.');
    } catch(err) {
      console.error(`Failed to clear cached media files: ${err}`);
    }
  }

  if(config.cache_control) {
    deleteStatic();

    let hours = Number(config.cache_control_interval);
    if (!Number.isFinite(hours) || hours < 1) {
      hours = 24;
    }

    setInterval(() => {
      deleteStatic();
    }, Math.min(1000 * 60 * 60 * hours, maxIntervalMs));
  }
}
