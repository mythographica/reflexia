const greet = require('./lib/greet.js').greet;
const mn = require('mnemonica');
module.exports = {
  version: 2,
  boot(x, ctx) {
    const info = ctx && ctx.inspect ? ctx.inspect('k185mod_main_v1') : null;
    return {msg: greet('k185'), doubled: x * 2, v: 2, sawV1: !!(info && info.ok), hasMnemonica: !!mn.define || Object.keys(mn).length > 0};
  }
};
