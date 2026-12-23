'use strict';

const fs = require('fs');

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Text of a configuration file without a byte order mark, or null when the path
 * is missing or is not a regular file. Throws when the file is there but cannot
 * be read.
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
    // A socket, a link loop or a directory without read permission cannot be opened
    // either. Only a regular file counts as a config that cannot be read.
    if (isRegularFile(filePath)) throw error;
    return null;
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) return null;
    return fs.readFileSync(descriptor, 'utf8').replace(/^\uFEFF/, '');
  } finally {
    fs.closeSync(descriptor);
  }
}

module.exports = { readConfigText };
