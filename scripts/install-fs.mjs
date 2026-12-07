import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { hasForbiddenSuffix, lstatOrNull } from './install-guard.mjs';

export const SKIPPED_NESTED_FILES = new Set(['.DS_Store']);
export const FORBIDDEN_NESTED_DIRS = new Set([
  '.git',
  '.github',
  '.agents',
  'node_modules',
  'test',
  'scripts',
  'tmp',
  'dist-bundle',
]);

function isSkippedOrExcludedFile(name) {
  return SKIPPED_NESTED_FILES.has(name) || hasForbiddenSuffix(name);
}

export function validateSourceTree(srcPath, relLabel) {
  const st = lstatSync(srcPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink in source payload: "${relLabel}"`);
  }
  if (st.isDirectory()) {
    for (const name of readdirSync(srcPath)) {
      const childPath = join(srcPath, name);
      const childLabel = `${relLabel}/${name}`;
      const childStat = lstatSync(childPath);
      if (childStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink in source payload: "${childLabel}"`);
      }
      if (hasForbiddenSuffix(name)) {
        throw new Error(`Refusing non-runtime artifact inside source payload: "${childLabel}"`);
      }
      if (SKIPPED_NESTED_FILES.has(name)) continue;
      if (FORBIDDEN_NESTED_DIRS.has(name)) {
        throw new Error(`Refusing non-runtime entry inside source payload: "${childLabel}"`);
      }
      validateSourceTree(childPath, childLabel);
    }
    return;
  }
  if (!st.isFile()) {
    throw new Error(`Refusing unsupported file type in source payload: "${relLabel}"`);
  }
  if (hasForbiddenSuffix(relLabel)) {
    throw new Error(`Refusing non-runtime artifact inside source payload: "${relLabel}"`);
  }
}

function copyFileFromFdStrict(srcPath, destPath, srcStat, relLabel) {
  const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let srcFd;
  try {
    srcFd = openSync(srcPath, readFlags);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlink during copy: "${relLabel}"`);
    }
    throw err;
  }

  try {
    const fdStat = fstatSync(srcFd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new Error(`Refusing non-regular file during copy: "${relLabel}"`);
    }
    if (fdStat.dev !== srcStat.dev || fdStat.ino !== srcStat.ino) {
      throw new Error(`Source file identity changed during copy: "${relLabel}"`);
    }
    mkdirSync(dirname(destPath), { recursive: true });
    const writeFlags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
    const mode = Number(srcStat.mode & 0o777n) || 0o644;
    const destFd = openSync(destPath, writeFlags, mode);
    try {
      const destFdStat = fstatSync(destFd, { bigint: true });
      if (!destFdStat.isFile()) {
        throw new Error(`Refusing non-regular destination during copy: "${destPath}"`);
      }
      const chunkBuf = Buffer.allocUnsafe(65536);
      let readOffset = 0;
      while (true) {
        const bytesRead = readSync(srcFd, chunkBuf, 0, chunkBuf.length, readOffset);
        if (bytesRead === 0) break;
        let writtenTotal = 0;
        while (writtenTotal < bytesRead) {
          const written = writeSync(destFd, chunkBuf, writtenTotal, bytesRead - writtenTotal);
          if (written <= 0) throw new Error(`Short write while copying "${relLabel}"`);
          writtenTotal += written;
        }
        readOffset += bytesRead;
      }
    } finally {
      closeSync(destFd);
    }
  } finally {
    closeSync(srcFd);
  }
}

export function copyEntryStrict(srcPath, destPath, relLabel) {
  const srcStat = lstatSync(srcPath, { bigint: true });
  if (srcStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink during copy: "${relLabel}"`);
  }
  const destStat = lstatOrNull(destPath);
  if (destStat && destStat.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at destination: "${destPath}"`);
  }
  if (srcStat.isDirectory()) {
    mkdirSync(destPath, { recursive: true });
    for (const name of readdirSync(srcPath)) {
      const childSrc = join(srcPath, name);
      const childStat = lstatSync(childSrc);
      if (childStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink during copy: "${relLabel}/${name}"`);
      }
      if (hasForbiddenSuffix(name)) {
        throw new Error(`Refusing non-runtime artifact during copy: "${relLabel}/${name}"`);
      }
      if (isSkippedOrExcludedFile(name)) continue;
      copyEntryStrict(childSrc, join(destPath, name), `${relLabel}/${name}`);
    }
    return;
  }
  if (!srcStat.isFile()) {
    throw new Error(`Refusing non-regular file during copy: "${relLabel}"`);
  }
  copyFileFromFdStrict(srcPath, destPath, srcStat, relLabel);
}
