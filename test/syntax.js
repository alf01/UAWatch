// Плагін має бути чистим ES5 — старі телевізори не розуміють ES6.
const fs = require('fs');
const path = require('path');
require('acorn').parse(fs.readFileSync(path.join(__dirname, '..', 'uawatch.js'), 'utf8'), { ecmaVersion: 5 });
console.log('syntax: ES5 OK');
