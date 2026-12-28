import { parentPort, workerData } from 'node:worker_threads';
import JSZip from 'jszip';
import { SHADOW } from '../../src/template-contract.ts';
import { bindings, internalBindings, transpileOGraf } from './ograf-template.ts';
import type { OGrafDesign, OGrafResult } from '../../shared/ograf.ts';

declare const OGRAF_RUNTIME: string;
async function compile(input: OGrafDesign): Promise<OGrafResult> {
  const { code, key, rate, duration, canvasWidth, canvasHeight } = input;
  const dimensions = [duration, rate.numerator, rate.denominator, canvasWidth, canvasHeight, input.width, input.height];
  if (!/^d1-[0-9a-z]{14}$/.test(key) || !dimensions.every(n => Number.isSafeInteger(n) && n > 0)
    || code.length > 512_000 || JSON.stringify(input.props).length > 2_000_000) {
    throw new Error('OGraf 设计标识、尺寸、时长或模板大小无效');
  }
  const { name, body, guardedAccess, reasons } = transpileOGraf(code, input.props);
  if (reasons.length) return { kind: 'fallback', reason: '尚未支持：' + reasons.join('、') };
  const manifest = {
    $schema: 'https://ograf.ebu.io/v1/specification/json-schemas/graphics/schema.json',
    id: 'ae-' + key, version: '1.0.0', name: key, author: { name: 'AgentEditing' },
    main: 'graphic.js', supportsRealTime: false, supportsNonRealTime: true, stepCount: 1,
    schema: { type: 'object', properties: {}, additionalProperties: false },
    renderRequirements: [{
      resolution: { width: { ideal: canvasWidth }, height: { ideal: canvasHeight } },
      frameRate: { ideal: rate.numerator / rate.denominator },
    }],
    v_bmd: { duration: duration * rate.denominator / rate.numerator },
  };
  // Use only the fields the runtime expects. No path, timeline or original item data.
  const spec = JSON.stringify({
    key, rate, duration, canvasWidth, canvasHeight, fit: input.fit, width: input.width, height: input.height, props: input.props,
  });
  const moduleText = [
    OGRAF_RUNTIME,
    'export default AgentEditingGraphic.createGraphic(JSON.parse(' + JSON.stringify(spec) + '),',
    '({' + [...bindings, ...internalBindings, ...SHADOW].join(',') + '}) => {', body, 'return ' + name + ';', '});',
  ].join('\n');
  const zip = new JSZip();
  const date = new Date(Date.UTC(2000, 0, 1));
  zip.file(key + '.ograf.json', JSON.stringify(manifest), { date });
  zip.file('graphic.js', moduleText, { date });
  return { kind: 'native', guardedAccess, bytes: await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }) };
}

compile(workerData).then(
  result => parentPort!.postMessage(result),
  error => parentPort!.postMessage({ kind: 'blocked', reason: error instanceof Error ? error.message : 'OGraf 编译失败' }),
);
