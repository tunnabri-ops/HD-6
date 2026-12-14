'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createState, validateState, seedDemo } = require('./desk');

function dataPath(explicit) {
  return path.resolve(explicit || process.env.HD6_DATA || 'hd6-data.json');
}

function load(file, { demo = false } = {}) {
  if (!fs.existsSync(file)) {
    const state = createState();
    if (demo) seedDemo(state);
    save(file, state);
    return state;
  }
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = validateState(state);
  if (problems.length) throw new Error(`invalid data file ${file}: ${problems.join('; ')}`);
  return state;
}

/* Write to a temp file then rename, so a crash cannot truncate the data. */
function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

module.exports = { dataPath, load, save };
