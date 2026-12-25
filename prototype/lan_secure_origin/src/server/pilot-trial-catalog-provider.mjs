import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PILOT_INSTANCE_ID = 'vreconder-pilot-trial';
const DEFAULT_SYNTHETIC_DURATION_SECONDS = 30.0;

function normalizeRootPath(dirPath) {
  return path.resolve(dirPath).replace(/\\/g, '/').replace(/\/+$/, '');
}

function computeDeterministicOshash(filename, size) {
  return crypto
    .createHash('sha256')
    .update(`v2:${filename}:${size}`)
    .digest('hex')
    .slice(0, 16);
}

function listDeterministicMp4Files(mediaDir) {
  if (!mediaDir || !fs.existsSync(mediaDir)) {
    return [];
  }
  const entries = fs.readdirSync(mediaDir, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.mp4'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return filenames.map((filename) => {
    const fullPath = path.join(mediaDir, filename);
    const stat = fs.statSync(fullPath);
    return {
      filename,
      size: stat.size
    };
  });
}

/**
 * Creates a Stash v0.32.1-compatible synthetic catalog snapshot provider
 * backed by top-level .mp4 files in the isolated pilot mediaDir.
 *
 * @param {object} options
 * @param {string} options.mediaDir
 * @param {string} [options.instanceId='vreconder-pilot-trial']
 * @param {number} [options.defaultDurationSeconds=30.0]
 * @returns {{ stashSnapshotProvider: () => object, rootAvailability: object, instanceId: string }}
 */
export function createPilotSyntheticCatalogProvider({
  mediaDir,
  instanceId = DEFAULT_PILOT_INSTANCE_ID,
  defaultDurationSeconds = DEFAULT_SYNTHETIC_DURATION_SECONDS
} = {}) {
  if (typeof mediaDir !== 'string' || mediaDir.trim() === '') {
    throw new TypeError('createPilotSyntheticCatalogProvider requires a non-empty mediaDir');
  }
  if (typeof instanceId !== 'string' || instanceId.trim() === '') {
    throw new TypeError('createPilotSyntheticCatalogProvider requires a non-empty instanceId');
  }

  const normalizedRoot = normalizeRootPath(mediaDir);
  const rootAvailability = {
    [normalizedRoot]: {
      basePath: normalizedRoot,
      accessible: true,
      status: 'ONLINE'
    }
  };

  function stashSnapshotProvider() {
    const files = listDeterministicMp4Files(mediaDir);
    const scenes = files.map((fileInfo, index) => {
      const ordinal = index + 1;
      const oshash = computeDeterministicOshash(fileInfo.filename, fileInfo.size);
      const title = path.basename(fileInfo.filename, path.extname(fileInfo.filename));
      return {
        id: `pilot-scene-v2-${ordinal}`,
        title,
        o_counter: 0,
        play_count: 0,
        play_duration: 0,
        last_played_at: null,
        files: [
          {
            id: `pilot-file-v2-${ordinal}`,
            path: `${normalizedRoot}/${fileInfo.filename}`,
            basename: fileInfo.filename,
            size: fileInfo.size,
            duration: defaultDurationSeconds,
            fingerprints: [
              {
                type: 'oshash',
                value: oshash
              }
            ]
          }
        ]
      };
    });

    return {
      data: {
        findScenes: {
          count: scenes.length,
          scenes
        }
      }
    };
  }

  return {
    stashSnapshotProvider,
    rootAvailability,
    instanceId: instanceId.trim()
  };
}
