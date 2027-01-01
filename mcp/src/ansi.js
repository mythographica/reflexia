'use strict';

function makeAnsi(enabled) {
  const wrap = (code) => (s) => enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s);
  return {
    reset: '\x1b[0m',
    dim: wrap(2),
    bold: wrap(1),
    cyan: wrap(36),
    green: wrap(32),
    magenta: wrap(35),
    yellow: wrap(33),
    blue: wrap(34),
    red: wrap(31),
    gray: wrap(90),
  };
}

module.exports = { makeAnsi };
