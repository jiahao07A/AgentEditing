import * as Babel from '@babel/standalone';
import type { PluginObject, NodePath, types as t } from '@babel/core';
import { templateName, validateTemplate } from '../../src/template-contract.ts';
import { checkHostProp, checkHostProps, checkHostTag, checkTemplateKey, fallbackTags } from '../../src/export/ograf/template-policy.ts';

export const bindings = ['React', 'useCurrentFrame', 'useVideoConfig', 'interpolate', 'interpolateColors', 'spring', 'Easing', 'random', 'AbsoluteFill', 'Array'];
const step = '__ografStep';
const propertyKey = '__ografKey';
export const internalBindings = [step, propertyKey];
const allowed = new Set([...bindings, 'Math', 'Object', 'String', 'Number', 'Boolean', 'parseFloat', 'parseInt', 'undefined', 'Infinity', 'NaN', 'JSON']);
const fallbackBindings = new Set(['Sequence', 'Audio', 'Video', 'Img', 'staticFile', 'OffthreadVideo', 'useEffect', 'useState', 'useRef', 'Date', 'performance']);
const fallbackReact = new Set(['useEffect', 'useLayoutEffect', 'useState', 'useReducer', 'useRef', 'useMemo', 'useCallback', 'memo', 'forwardRef']);
const namespaces = {
  React: ['createElement', 'Fragment'],
  Array: ['from', 'of', 'isArray'],
  Object: ['entries', 'fromEntries', 'hasOwn', 'is', 'keys', 'values'],
  String: ['fromCharCode', 'fromCodePoint', 'raw'],
  Number: ['isFinite', 'isInteger', 'isNaN', 'isSafeInteger', 'parseFloat', 'parseInt', 'EPSILON', 'MAX_VALUE', 'MIN_VALUE', 'MAX_SAFE_INTEGER', 'MIN_SAFE_INTEGER', 'POSITIVE_INFINITY', 'NEGATIVE_INFINITY', 'NaN'],
  JSON: ['parse', 'stringify'],
  Math: Object.getOwnPropertyNames(Math),
};
const callableNamespaces = new Set(['Array', 'String', 'Number']);
const forbiddenSyntax = new Set([
  'ThisExpression', 'Import', 'ImportExpression', 'MetaProperty', 'WithStatement', 'NewExpression',
  'ClassExpression', 'ClassDeclaration', 'ObjectMethod', 'RegExpLiteral', 'TryStatement',
  'WhileStatement', 'DoWhileStatement', 'TaggedTemplateExpression',
]);

// Only literal forms are folded. Never evaluate submitted expressions during compilation.
function staticKey(node: t.Node, computed: boolean): string | number | undefined {
  if (node.type === 'Identifier' && !computed) return node.name;
  if (node.type === 'StringLiteral' || node.type === 'NumericLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticKey(node.left, true);
    const right = staticKey(node.right, true);
    if (typeof left === 'number' && typeof right === 'number') return left + right;
    if (left !== undefined && right !== undefined) return String(left) + String(right);
  }
}

function isComponent(node: t.Node | null | undefined): boolean {
  return node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionDeclaration';
}

function checkStaticHostProp(key: string, value: t.Node): boolean {
  checkHostProp(key);
  if (key === 'style' && value.type === 'ObjectExpression') {
    let guarded = false;
    for (const entry of value.properties) {
      const name = entry.type === 'ObjectProperty' ? staticKey(entry.key, entry.computed) : undefined;
      if (name !== undefined && entry.type === 'ObjectProperty' && entry.value.type === 'StringLiteral') {
        checkHostProps({ style: { [name]: entry.value.value } });
      } else if (name === undefined || (entry.type === 'ObjectProperty' && entry.value.type !== 'NumericLiteral')) guarded = true;
    }
    return guarded;
  }
  if (value.type === 'StringLiteral') checkHostProps({ [key]: value.value });
  return /^(?:style|href|xlink:?href|fill|stroke|filter|mask|clip-?path|cursor|marker)/i.test(key)
    && !['StringLiteral', 'NumericLiteral', 'NullLiteral'].includes(value.type);
}

function checkElement(path: NodePath<t.CallExpression>, reasons: Set<string>): boolean {
  const [tag, props] = path.node.arguments;
  if (!tag) throw new Error('缺少宿主标签或模板组件');
  if (tag.type === 'StringLiteral') {
    if (fallbackTags.has(tag.value)) reasons.add(tag.value);
    else checkHostTag(tag.value);
  } else if (tag.type === 'Identifier') {
    const binding = path.scope.getBinding(tag.name);
    if (!binding && fallbackBindings.has(tag.name)) reasons.add(tag.name);
    else if (!binding && tag.name !== 'AbsoluteFill') throw new Error('无法确认模板组件');
    else if (binding && (!binding.constant || !isComponent(
      binding.path.node.type === 'VariableDeclarator' ? binding.path.node.init : binding.path.node,
    ))) throw new Error('无法确认动态宿主标签或组件');
  } else if (!isComponent(tag) && !(tag.type === 'MemberExpression' && tag.object.type === 'Identifier'
    && tag.object.name === 'React' && !path.scope.getBinding('React') && staticKey(tag.property, tag.computed) === 'Fragment')) {
    throw new Error('无法确认动态宿主标签或组件');
  }
  // An unexpanded prop object only runs in the native renderer, where every
  // resulting host prop passes the runtime check.
  if (!props || props.type === 'NullLiteral') return false;
  if (props.type !== 'ObjectExpression') return true;
  let guarded = false;
  for (const prop of props.properties) {
    const key = prop.type === 'ObjectProperty' ? staticKey(prop.key, prop.computed) : undefined;
    if (key === undefined) guarded = true;
    else if (prop.type === 'ObjectProperty' && ((tag.type === 'StringLiteral' && !fallbackTags.has(tag.value)) || tag.type === 'Identifier' && tag.name === 'AbsoluteFill')) {
      guarded = checkStaticHostProp(String(key), prop.value) || guarded;
    } else if (tag.type === 'StringLiteral' && fallbackTags.has(tag.value) && !/^(?:src|srcSet)$/i.test(String(key))) {
      checkHostProp(String(key));
    }
  }
  return guarded;
}

export function transpileOGraf(code: string, props: object) {
  validateTemplate(code);
  const name = templateName(code);
  const reasons = new Set<string>();
  let guardedAccess = false;
  const result = Babel.transform(code, {
    filename: 'graphic.jsx', sourceType: 'script', comments: false,
    presets: [['react', { runtime: 'classic' }]],
    plugins: [({ types }): PluginObject => ({ visitor: {
      Program: { exit(program) {
        program.scope.crawl();
        const component = program.scope.getBinding(name);
        if (!component?.constant || component.path.node.type !== 'VariableDeclarator' || !isComponent(component.path.node.init)) {
          throw new Error('模板入口必须是固定声明的组件函数');
        }
        for (const key of Object.keys(program.scope.globals)) {
          if (fallbackBindings.has(key)) reasons.add(key);
          else if (!allowed.has(key)) throw new Error('不允许访问全局对象 ' + key);
        }
        const budget = () => types.expressionStatement(types.callExpression(types.identifier(step), []));
        program.traverse({
          Identifier(path) {
            const { node, parent } = path;
            if (internalBindings.includes(node.name)) throw new Error('不允许使用编译器保留名称 ' + node.name);
            if (!path.isReferencedIdentifier() || path.scope.getBinding(node.name) || !Object.hasOwn(namespaces, node.name)) return;
            const namespace = node.name as keyof typeof namespaces;
            if (parent.type === 'VariableDeclarator' && parent.init === node && parent.id.type === 'ObjectPattern') {
              for (const prop of parent.id.properties) {
                const key = prop.type === 'ObjectProperty' ? staticKey(prop.key, prop.computed) : undefined;
                if (namespace === 'Math' && key === 'random') reasons.add('非确定性随机数');
                else if (typeof key !== 'string' || !namespaces[namespace].includes(key) || namespace === 'React') {
                  throw new Error('不允许解构 ' + node.name + ' 的属性');
                }
                checkTemplateKey(key);
              }
              return;
            }
            const directCall = parent.type === 'CallExpression' && parent.callee === node;
            const memberAccess = parent.type === 'MemberExpression' && parent.object === node;
            if (!memberAccess && !(directCall && callableNamespaces.has(node.name))) {
              throw new Error('不允许间接访问 ' + node.name);
            }
          },
          enter(path) {
            const { node, parent } = path;
            if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'random'
              && !path.scope.getBinding('random')) {
              if (node.arguments.length !== 1) throw new Error('random 需要一个种子参数');
              if (node.arguments[0].type === 'NullLiteral') reasons.add('非确定性随机数');
            }
            if (forbiddenSyntax.has(node.type) || (node.type === 'ForStatement' && !node.test)
              || (node.type === 'UnaryExpression' && node.operator === 'delete')
              || ('generator' in node && node.generator)) throw new Error('不允许的模板语法 ' + node.type);
            if (node.type === 'AwaitExpression' || ('async' in node && node.async) || (node.type === 'ForOfStatement' && node.await)) {
              reasons.add('异步动画');
            }
            if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') {
              const target = node.type === 'AssignmentExpression' ? node.left : node.argument;
              if (target.type !== 'Identifier' || !path.scope.getBinding(target.name)) throw new Error('只允许修改模板局部变量');
            }
            if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left.type !== 'VariableDeclaration'
              && (node.left.type !== 'Identifier' || !path.scope.getBinding(node.left.name))) {
              throw new Error('只允许修改模板局部变量');
            }
            if (node.type === 'ObjectProperty' || node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
              const key = staticKey(node.type === 'ObjectProperty' ? node.key : node.property, node.computed);
              if (key !== undefined) checkTemplateKey(key);
              else if (node.computed) guardedAccess = true;
              if (node.type !== 'ObjectProperty' && node.object.type === 'Identifier' && !path.scope.getBinding(node.object.name)
                && Object.hasOwn(namespaces, node.object.name)) {
                const namespace = node.object.name as keyof typeof namespaces;
                if (namespace === 'Math' && key === 'random') reasons.add('非确定性随机数');
                else if (namespace === 'React' && typeof key === 'string' && fallbackReact.has(key)) reasons.add('React.' + key);
                else if (typeof key !== 'string' || !namespaces[namespace].includes(key)) throw new Error('不允许访问 ' + namespace + ' 的属性');
                if (namespace === 'React' && key === 'createElement') {
                  if (parent.type !== 'CallExpression' || parent.callee !== node) throw new Error('不允许间接调用 React.createElement');
                  guardedAccess = checkElement(path.parentPath as NodePath<t.CallExpression>, reasons) || guardedAccess;
                }
              }
            }
          },
        });
        // Instrument after inspection so inserted identifiers cannot look like
        // authored access. Count both loop turns and helper/component calls.
        program.traverse({
          Function(path) {
            if (path.node.body.type === 'BlockStatement') path.node.body.body.unshift(budget());
            else path.node.body = types.blockStatement([budget(), types.returnStatement(path.node.body)]);
          },
          'ForStatement|ForInStatement|ForOfStatement'(path: NodePath<t.ForStatement | t.ForInStatement | t.ForOfStatement>) {
            const { node } = path;
            if (node.body.type === 'BlockStatement') node.body.body.unshift(budget());
            else node.body = types.blockStatement([budget(), node.body]);
          },
          'MemberExpression|OptionalMemberExpression'(path: NodePath<t.MemberExpression | t.OptionalMemberExpression>) {
            if (path.node.computed && staticKey(path.node.property, true) === undefined) {
              path.node.property = types.callExpression(types.identifier(propertyKey), [path.node.property as t.Expression]);
            }
          },
          ObjectProperty(path) {
            if (path.node.computed && staticKey(path.node.key, true) === undefined) {
              path.node.key = types.callExpression(types.identifier(propertyKey), [path.node.key as t.Expression]);
            }
          },
        });
      } },
    } })],
  });
  if (!result?.code) throw new Error('JSX 转译失败');
  if (/(?:https?:\/\/|file:|blob:|data:|\/media\/uploads\/|url\(\s*[^#])/i.test(result.code + JSON.stringify(props))) reasons.add('外部资源');
  if (reasons.size && guardedAccess) throw new Error('动态属性需要原生渲染保护，无法安全转为视频');
  return { name, body: result.code, guardedAccess, reasons: [...reasons] };
}
