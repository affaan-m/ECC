'use strict';

const fs = require('fs');

/**
 * Text of a configuration file, or null when the path is missing or is not a
 * regular file. Throws when the file is there but cannot be read.
 *
 * The check and the read use one descriptor. A path that is replaced in between
 * therefore gives the file that was checked, never the other one.
 */
function readConfigText(filePath) {
  let descriptor;
  try {
    // O_NONBLOCK: a FIFO must not wait for a writer. These flags never create a
    // file; the mode only keeps the descriptor explicit.
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0), 0o600);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    return fs.fstatSync(descriptor).isFile() ? fs.readFileSync(descriptor, 'utf8').replace(/^\uFEFF/, '') : null;
  } finally {
    fs.closeSync(descriptor);
  }
}

module.exports = { readConfigText };
