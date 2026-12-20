// Local files only. Keep historical seconds-based inputs out of segment-v2.
import { readFileSync } from 'node:fs';
import { reproduceLegacy } from './evaluation/legacy.mjs';
import { evaluate } from './evaluation/report.mjs';

try {
  const [path, groups, ...extra] = process.argv.slice(2);
  if (!path || extra.length || (groups && !/^--groups=[A-G](,[A-G])*$/.test(groups))) {
    throw new Error('用法: node semantic-baseline.mjs <file.json> [--groups=A,E]');
  }
  const input = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (Array.isArray(input)) {
    if (groups) throw new Error('旧版复算不支持 --groups');
    reproduceLegacy(input);
  } else {
    const result = evaluate(input, groups?.slice('--groups='.length).split(','));
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
