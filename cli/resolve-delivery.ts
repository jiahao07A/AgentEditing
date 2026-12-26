import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { deliver } from '../server/resolve/delivery.ts';

const { values } = parseArgs({ options: {
  profile: { type: 'string' }, package: { type: 'string' }, base: { type: 'string' },
  output: { type: 'string' }, workers: { type: 'string' }, help: { type: 'boolean' },
} });
if (values.help || !values.profile || !values.package || !values.base || !values.output) {
  console.log('npm run resolve:deliver -- --profile <签发包的本机配置目录> --package <交接目录> --base <关闭原生动画的完整底片.mp4> --output <新文件.mp4> [--workers 3]');
  console.log('底片须保留原剪辑和声音，使用相同的画幅、帧率、长度及起点。不会读取达芬奇中后续编辑的动画位置。');
  if (!values.help) process.exitCode = 1;
} else {
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  const started = Date.now();
  let previous = 0;
  const result = await deliver({
    profile: resolve(values.profile), root: resolve(values.package), base: resolve(values.base),
    output: resolve(values.output), concurrency: Number(values.workers ?? 3), signal: abort.signal,
    progress(done, total) {
      if (Date.now() - previous < 10000 && done < total) return;
      previous = Date.now();
      console.log(Math.round((previous - started) / 1000) + 's', done + '/' + total, done === total ? '正在封装并解码校验' : '合成中');
    },
  });
  console.log('完成结构、音轨连续性和解码校验，请复核实际画面', result);
}
