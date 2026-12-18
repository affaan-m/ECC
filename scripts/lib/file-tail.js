'use strict';

const fs = require('fs');

const DEFAULT_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** Last `tailBytes` as UTF-8 text; optionally include the raw byte length. Null when unreadable. */
function readFileTail(filePath, tailBytes, options = {}) {
  let fd;
  try {
    // Read-only flags never create a file; keep the descriptor mode explicit.
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0), 0o600);
  } catch {
    return null;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = stat.size;
    const start = Math.max(0, size - tailBytes);
    const length = size - start;
    if (length <= 0) {
      return { text: '', truncated: false, ...(options.includeByteLength ? { byteLength: 0 } : {}) };
    }

    const buffer = Buffer.alloc(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      const count = fs.readSync(fd, buffer, bytesRead, length - bytesRead, start + bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    return {
      text: buffer.toString('utf8', 0, bytesRead),
      truncated: start > 0,
      ...(options.includeByteLength ? { byteLength: bytesRead } : {})
    };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

module.exports = { DEFAULT_TRANSCRIPT_TAIL_BYTES, readFileTail };
