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

const protect = /保留|保持|保护|避开|原样|原画|回到本人|留白|跳过|排除|原封|维持|勿|禁|别|不|无需|无须|避免|除外|静置|\b(?:keep|preserve|protect|leave|skip|exclude|avoid|unchanged|untouched|do not|don't|never)\b/iu;
const clauseBreak = /[，,。；;!?！？\n]|(?<!\d)\.|\.(?!\d)/u;
const chineseDigits = '零一二三四五六七八九';

function normalizeTimeNumbers(text: string) {
  return text.replace(/[零一二两三四五六七八九十百千]+(?=\s*(?:秒|帧|[-–—~～至到]))/gu, (value) => {
    const digits = value.replace(/两/g, '二');
    if (/^[零一二三四五六七八九]$/u.test(digits)) {
      return String(chineseDigits.indexOf(digits));
    }
    if (!/^(?:[一二三四五六七八九]千)?(?:[零一二三四五六七八九]?百)?(?:[零一二三四五六七八九]?十)?[零一二三四五六七八九]?$/u.test(digits)) return value;
    let total = 0, digit: number | undefined;
    for (const char of digits) {
      const scale = ({ 十: 10, 百: 100, 千: 1000 } as Record<string, number>)[char];
      if (scale) {
        total += (digit ?? 1) * scale;
        digit = undefined;
      } else digit = chineseDigits.indexOf(char);
    }
    return String(total + (digit ?? 0));
  });
}

function normalizeLeadingRange(text: string) {
  const first = /(?:最开始|最初|开头|片头|起始|前|头)\s*的?\s*(\d+(?:\.\d+)?)\s*(秒|帧)|\bfirst\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|frames?)\b/iu;
  const match = first.exec(text);
  if (!match) return text;
  const [, zhNumber, zhUnit, enNumber, enUnit] = match;
  // A complementary, exactly matching preserve-to-end instruction is
  // already enforced by the exclusive end of the leading interval.
  if (zhNumber && zhUnit) {
    const complement = new RegExp(`[，,。；;]\\s*${zhNumber.replace('.', '\\.')}\\s*${zhUnit}\\s*(?:之后|以后|以外|后)\\s*(?:的)?(?:画面|原画)?\\s*(?:保留|保持)(?:原画|原样|不变)(?=[，,。；;！!]|$)`, 'u');
    text = text.replace(complement, '');
  }
  return text.replace(first, `0-${zhNumber ?? enNumber}${zhUnit ?? enUnit}`);
}

// A recognized parent range must not swallow an unsupported exception such
// as "只配 4-12 秒，5 秒这帧不要覆盖". Alignment cues and clip lengths do not
// grant permission to place footage outside the explicit ranges.
function hasUnparsedTimeLimit(remaining: string) {
  return remaining.split(clauseBreak).some((clause) => {
    if (/(?:前半|后半|开头|开场|开篇|前段|后段|片头|片尾|结尾|中间|后面|之前|之后|以前|以后|末尾|尾部|最初|起始|最开始)/u.test(clause) &&
        /(?:只|仅|范围|保留|保持|不动|不改|不要|配片|补画面|配画面)/u.test(clause)) return true;
    if (/\b(?:first|last|opening|closing|beginning|end|half|rest|remainder)\b/iu.test(clause) &&
        /\b(?:only|keep|preserve|leave|skip|edit|add|cover|insert|b-roll|untouched)\b/iu.test(clause)) return true;
    // An unparsed timestamp is never permission for the whole timeline.
    // Remove only the aspect ratio itself, not other timecodes in the same clause.
    const withoutRatio = clause.replace(/(?<![\d:：])(?:9[:：]16|16[:：]9|4[:：]3|3[:：]4|1[:：]1)(?![\d:：])/gu,
      (match, index: number) => {
        const before = clause.slice(0, index).trimEnd();
        const after = clause.slice(index + match.length).trimStart();
        if (/(?:在|于|从|到|第|时码|\bat|\bfrom|\buntil)$/iu.test(before)
          || /^(?:处|时|秒|帧|的地方|附近|开始|之后|以前|前|后)/u.test(after)) return match;
        return /(?:竖屏|横屏|画幅|宽高比|比例|\baspect ratio)\s*(?:为|是|[:：=])?$/iu.test(before)
          || /^(?:的\s*)?(?:竖屏|横屏|画幅|宽高比|比例|aspect ratio\b)/iu.test(after) ? '' : match;
      });
    if (/\d+\s*[:：]\s*\d{2}/u.test(withoutRatio)) return true;
    const englishTiming = /\b(?:first|last|before|after|from|until|between|through|at|only)\b/iu.test(clause);
    if ((/\b(?:seconds?|secs?|minutes?|mins?|hours?|frames?)\b/iu.test(clause) ||
        /\d+(?:\.\d+)?\s*(?:s|ms|min|h)\b/iu.test(clause)) && (englishTiming || protect.test(clause))) return true;
    if (/(?:[零一二两三四五六七八九十百千万几半]+\s*(?:来|多|余|左右|几)?|\d+\s*(?:来|多|余|左右|几))\s*(?:秒|分(?:钟)?|小时|帧)/u.test(clause) &&
        /(?:前|后|头|尾|第|从|到|限于|只|仅|保留|保持|原样|原画|避开|跳过)/u.test(clause)) return true;
    if (!/\d+(?:\.\d+)?\s*(?:秒|帧|分(?:钟)?|小时|s\b)/iu.test(clause)) return false;
    if (/(?:最后|尾部|末尾|尾声|片尾|末段|尾)\s*的?\s*\d/u.test(clause)) return true;
    if (protect.test(clause)) return true;
    // A duration alone is not an authorized start/end. A per-shot duration
    // does not limit the portion of the timeline to be edited.
    if (/(?:只|仅|限于|限定|最多|至多)/u.test(clause) &&
        !/(?:每(?:个镜头|段|条|镜|个片段)|单(?:个镜头|段|条|镜))/u.test(clause)) return true;
    const rest = clause.replace(/第?\s*\d+(?:\.\d+)?\s*(?:秒|帧|s\b)\s*(?:对准|对齐|卡准|同步)/giu, '');
    return /(?:第|从|前|后|到|限于)\s*\d+(?:\.\d+)?\s*(?:秒|帧|分(?:钟)?|小时|s\b)|\d+(?:\.\d+)?\s*(?:秒|帧|分(?:钟)?|小时|s\b)\s*(?:前|后|处|这|开始|截止|为止)|\d+\s*[-–至到]\s*\d+\s*(?:秒|分(?:钟)?|小时|帧)/iu.test(rest);
  });
}

export function requestedRange(text: string, fps: number) {
  text = normalizeLeadingRange(normalizeTimeNumbers(text.replace(/[０-９]/gu, d => String(d.charCodeAt(0) - 0xff10))));
  const range = /(?<![\d:：.-])(?:第|从)?\s*(\d+(?:\.\d+)?)\s*(秒|帧|seconds?\b|secs?\b|frames?\b|s\b)?\s*(?:–|—|-|~|～|至|到|\bto\b|\band\b)\s*第?\s*(\d+(?:\.\d+)?)\s*(秒|帧|seconds?\b|secs?\b|frames?\b|s\b)/giu;
  const matches = [...text.matchAll(range)];
  if (hasUnparsedTimeLimit(text.replace(range, '，')))
    throw Error('无法确定完整剪辑范围，请明确起止秒或帧');
  if (!matches.length) return;
  const spans = matches.map((match, index) => {
    const [, left, unit, right, endUnit] = match;
    const frameUnit = (value: string) => /^(?:帧|frames?)$/iu.test(value);
    const factor = frameUnit(endUnit!) ? 1 : fps;
    const from = Math.round(Number(left) * factor), to = Math.round(Number(right) * factor);
    if ((unit && frameUnit(unit) !== frameUnit(endUnit!)) || from >= to || ![from, to].every(Number.isSafeInteger))
      throw Error('时间范围无效');
    const next = matches[index + 1];
    const raw = text.slice(match.index + match[0].length, next?.index);
    // In "只配 4-12 秒，保留 7-9 秒", the bare verb governs the next range.
    // Keep a complete trailing instruction such as "保留本人" with this range.
    const nextInstruction = /[，,。；;.\n]\s*(?:(?:请|并|但|再|同时|务必|\bbut\b|\band\b)\s*)*(?:保留|保持|跳过|排除|避开|保护|(?:别|不要|勿|避免|不得|禁止|不许)(?:动|改|改动|修改|编辑|覆盖|配片|配画面|补画面)|\b(?:keep|preserve|protect|leave|skip|exclude|avoid)\b)\s*$/iu;
    const own = next ? raw.replace(nextInstruction, '') : raw;
    const detail = own.replace(/^[，,、：:\s]+/u, '').split(clauseBreak)[0]!.trim();
    const prefix = text.slice(0, match.index).split(clauseBreak).at(-1)!.trim();
    // Default to protecting subranges unless the associated clause positively
    // requests an edit. Unknown wording must not silently widen a parent range.
    const positive = /^(?:请|仅|只|自动|需要|用来|要|给我|帮我|直接|继续|重新|先|再)*(?:配|补|用|使用|插入|加|放|展示|显示|铺|换|替换|剪|覆盖|安排|切至|切到|选|上|做|添加|呈现)/u;
    const beforeAction = /(?:配|配片|配画面|剪辑|覆盖|补画面|插入|替换|只在|仅在|范围|从|给|限于)$/u.test(prefix) ||
      /\b(?:add|edit|insert|place|cover|apply)\b/iu.test(prefix);
    const isObject = /^(?:只用|优先|仅用|排除|禁止使用|不要用|不得使用).*(?:共享|精选|素材夹)/u.test(detail);
    const preserveOtherTracks = /^(?:保留|保持|别动|不要动|不要改)(?:原声|音频|字幕|箭头|主轨|总长)(?:[、和及与](?:原声|音频|字幕|箭头|主轨|总长))*(?:不变)?$/.test(detail);
    const clipLength = /^(?:每段|每个镜头|每条|每镜|时长)\s*\d+(?:\.\d+)?\s*(?:秒|帧|s)$/iu.test(detail);
    const separate = isObject || preserveOtherTracks || clipLength;
    const explicit = positive.test(detail) || ((!detail || separate) && (matches.length === 1 || beforeAction));
    const keep = protect.test(prefix) || (!separate && protect.test(detail)) || !explicit;
    return { from, to, keep };
  }).sort((a, b) => a.from - b.from);
  return { from: spans[0]!.from, to: Math.max(...spans.map((s) => s.to)), spans };
}
