const path = require('node:path');
module.exports = {
  greet(name) { return `hello ${name} from ${path.basename(__filename)} (dirname=${path.basename(__dirname)})`; }
};
