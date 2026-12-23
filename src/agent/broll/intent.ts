/** User intent is captured once by the editor or by the MCP client, outside tool arguments. */
export interface BrollIntent {
  request: string;
  readOnly?: boolean;
  canSeeImages?: boolean;
}

const claudeRuns = new Map<string, { runId: string; intent: BrollIntent; signal: AbortSignal }>();

export function rememberClaudeRun(project: string, runId: string, intent: BrollIntent, signal: AbortSignal) {
  claudeRuns.set(project, { runId, intent, signal });
  signal.addEventListener('abort', () => {
    if (claudeRuns.get(project)?.runId === runId) claudeRuns.delete(project);
  }, { once: true });
}

export function claudeIntent(project: string, runId: unknown) {
  const entry = claudeRuns.get(project);
  if (!entry || entry.signal.aborted || entry.runId !== runId) throw Error('本轮剪辑请求已失效，请重新发起');
  return entry.intent;
}

export function readOnlyRequest(text: string) {
  text = text.replace(/先不要改(?:动)?/gu, '');
  return /只读|(?:只|仅)(?:给|要|提供|做|看)?[^，。；\n]{0,16}(?:建议|方案|查询|候选)|(?:请勿|禁止|不要|别|不许|不)(?:直接)?(?:操作|改动?|编辑|写入|执行|修改)|\bread[- ]only\b/iu.test(text);
}

export function previewRequest(text: string) {
  return /先看|先给我看|先不要改|先审|先预览|只给草案|先出草案|先给.{0,4}草案|手动审批|确认后|不要自动|preview first|draft only/iu.test(text);
}

export function requestedSource(text: string) {
  const normalized = text.replace(/\s*\/\s*/gu, '/');
  const quoted = /(?:共享媒体夹|共享夹|共享素材夹)(?:中|里)?(?:的)?\s*[「『“"]([^」』”"]+)[」』”"]|[「『“"]([^」』”"]+)[」』”"]\s*(?:共享媒体夹|文件夹|素材夹|夹)/gu;
  const matches = [...normalized.matchAll(quoted)];
  const denied = /(?:不|禁|别|避免|请勿|勿|无需|无须|排除)[^，,。；;\n]*$/u;
  if (matches.length > 1) throw Error('请一次指定一个共享夹');
  const root = /整个共享库|共享媒体夹全库|全部共享素材|共享夹根目录|共享媒体夹根目录/gu;
  const names = normalized.replace(root, (v) => ' '.repeat(v.length));
  const named = matches[0] ?? /(?:共享媒体夹|共享夹|共享素材夹)(?:中|里)?(?:的)?\s*([^，。！？、,;\s；「『“"]+?)(?=配片|配画面|[，。！？、,;\s；]|$)/u.exec(names);
  if (named) {
    const folder = (named[1] ?? named[2]!).trim();
    const prefix = normalized.slice(0, named.index);
    if (!folder || /^(?:中|里|的|全部|所有|根目录)$/.test(folder) || denied.test(prefix))
      throw Error('请明确共享夹完整路径');
    return { folder, use: /优先[^，。\n]*$/u.test(prefix) ? 'prefer' : 'only' };
  }
  const all = [...normalized.matchAll(root)];
  if (all.length === 1) {
    const prefix = normalized.slice(0, all[0]!.index);
    if (!denied.test(prefix) && /(?:使用|只用|允许|搜索|用|从|查找|访问)\s*$/.test(prefix)) return { folder: '/', use: 'only' };
  }
  if (all.length || /共享媒体夹|共享夹|共享素材夹|只用[^，。]*夹/u.test(normalized))
    throw Error('无法确定本轮共享夹，请在指令中明确夹名');
  return undefined;
}

export function requestedTarget(text: string) {
  // Bind the object of the edit verb. Later preservation clauses are not targets.
  const verbs = [...text.matchAll(/(?:只换|仅换|替换|换掉|更换)/gu)];
  if (!verbs.length) return;
  const action = verbs[0]!;
  const prefix = text.slice(0, action.index).split(/[，,。；;\n]/u).at(-1)!;
  if (verbs.length !== 1 || /不|禁止|请勿|别|无需|勿|无须|避免|取消|保留|跳过|排除/u.test(prefix))
    throw Error('替换目标不明确，请一次只指定一个要换的镜头');
  const clause = text.slice(action.index + action[0].length).trim().replace(/^镜头\s*/u, '');
  const named = /^[「『“"]([^」』”"]+)[」』”"]/u.exec(clause);
  if (named && !/^(?:last|selected)$/i.test(named[1]!.trim())) return named[1]!.trim();
  if (/^最后(?:一个|一段|一条|一镜)?/.test(clause)) return 'last';
  if (/^(?:当前|已)?(?:选中|选定|所选)/.test(clause)) return 'selected';
  const id = /^([A-Za-z0-9_-]+)(?:[，,。；;\s]|的|$)/u.exec(clause);
  if (id && !/^(?:last|selected)$/i.test(id[1]!)) return id[1]!;
  throw Error('请指定唯一要替换的补画面编号或选中该片段');
}

function selectOperator(prefix: string) {
  // Match the complete verb directly governing the select, including its
  // negation. An earlier restriction on other footage has a separate object.
  const text = prefix.replace(/\s+/gu, '');
  const verb = /(?:(?:不得|禁止|请勿|不要|不可|不许|不准|勿|别|不允许|不能|避免|不)(?:使用|选用|用)|排除|跳过|屏蔽|剔除|拒绝|禁用|(?<required>必用|必须使用|必须用|一定要用|只用|仅用|只使用|仅使用|选用|使用))$/u.exec(text);
  if (!verb) throw Error('请明确指定必用或排除的精选');
  const before = text.slice(0, verb.index)
    .replace(/(?:不要|不得|禁止|别|勿|不)(?:使用|用)(?:其他|其它|别的)(?:素材|原片|画面)$/u, '');
  if (/不|勿|禁|无须|无需|别|免|排除|取消|拒绝|跳过|剔除|屏蔽/u.test(before))
    throw Error('精选指令有歧义，请分开说明必用与排除的素材');
  return verb.groups?.required ? 'require' : 'exclude';
}

export function requestedSelects(text: string) {
  const required: string[] = [], excluded: string[] = [], sources: string[] = [];
  // Read the operator before each object, including unquoted names. Never
  // silently ignore an unrecognized constraint on a select.
  for (const clause of text.split(/[，,。；;\n]/u)) {
    if (!clause.replace(/[「『“"][^」』”"]+[」』”"]/gu, '').includes('精选')) continue;
    const parts = clause.split('精选');
    if (parts.length !== 2) throw Error('请分别列出每个精选及使用要求');
    const operator = selectOperator(parts[0]!);
    const selected = /^(?:[「『“"]([^」』”"]+)[」』”"]|([^，,。；;、\s「『“"]+?))\s*(所在原片|整条原片)?$/u.exec(parts[1]!.trim());
    const name = (selected?.[1] ?? selected?.[2])?.trim();
    if (!name)
      throw Error('无法确定精选限制，请用“只用精选「名称」”或“排除精选「名称」”');
    if (operator === 'exclude') (selected?.[3] ? sources : excluded).push(name);
    else required.push(name);
  }
  if (required.length > 1 || required.some((name) => excluded.includes(name) || sources.includes(name)))
    throw Error('精选要求冲突，请核对必用与排除范围');
  return { required: required[0], excluded, sources };
}

export interface RequestedSpan {
  from: number;
  to: number;
  keep: boolean;
}

export function requestedRange(text: string, fps: number) {
  const range = /(?:第|从)?\s*(\d+(?:\.\d+)?)\s*(秒|帧|s)?\s*(?:–|—|-|~|～|至|到)\s*第?\s*(\d+(?:\.\d+)?)\s*(秒|帧|s\b)/giu;
  const matches = [...text.matchAll(range)];
  if (!matches.length) {
    if (/(?:第|从|前|后)\s*\d+(?:\.\d+)?\s*(?:秒|帧|s\b)|\d+:\d{2}\s*[-–至到]|\d+\s*[-–至到]\s*\d+\s*秒/u.test(text))
      throw Error('无法确定完整剪辑范围，请明确起止秒或帧');
    return;
  }
  const spans = matches.map((match, index) => {
    const [, left, unit, right, endUnit] = match;
    const factor = endUnit === '帧' ? 1 : fps;
    const from = Math.round(Number(left) * factor), to = Math.round(Number(right) * factor);
    if ((unit && (unit === '帧') !== (endUnit === '帧')) || from >= to || ![from, to].every(Number.isSafeInteger))
      throw Error('时间范围无效');
    const raw = text.slice(match.index + match[0].length, matches[index + 1]?.index);
    const detail = raw.replace(/^[，,、：:\s]+/u, '').split(/[，,。；;\n]/u)[0]!.trim();
    const prefix = text.slice(0, match.index).split(/[，,。；;\n]/u).at(-1)!.trim();
    // Default to protecting subranges unless the associated clause positively
    // requests an edit. Unknown wording must not silently widen a parent range.
    const protect = /保留|保持|原样|原画|回到本人|留白|跳过|排除|原封|维持|勿|禁|别|不|无需|无须|避免|除外|静置/u;
    const positive = /^(?:请|仅|只|自动|需要|用来|要|给我|帮我|直接|继续|重新|先|再)*(?:配|补|用|使用|插入|加|放|展示|显示|铺|换|替换|剪|覆盖|安排|切至|切到|选|上|做|添加|呈现)/u;
    const beforeAction = /(?:配|配片|配画面|剪辑|覆盖|补画面|插入|替换|只在|仅在|范围|从|给|限于)$/u.test(prefix);
    const isObject = /^(?:只用|优先|仅用|排除|禁止使用|不要用|不得使用).*(?:共享|精选|素材夹)/u.test(detail);
    const preserveOtherTracks = /^(?:保留|保持|别动|不要动|不要改)(?:原声|音频|字幕|箭头|主轨|总长)(?:[、和及与](?:原声|音频|字幕|箭头|主轨|总长))*(?:不变)?$/.test(detail);
    const separate = isObject || preserveOtherTracks;
    const explicit = positive.test(detail) || ((!detail || separate) && (matches.length === 1 || beforeAction));
    const keep = protect.test(prefix) || (!separate && protect.test(detail)) || !explicit;
    return { from, to, keep };
  }).sort((a, b) => a.from - b.from);
  return { from: spans[0]!.from, to: Math.max(...spans.map((s) => s.to)), spans };
}
