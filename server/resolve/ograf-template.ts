import * as Babel from '@babel/standalone';
import type { PluginObject, NodePath, types as t } from '@babel/core';
import { graphicFontDependency, pushFamily, shorthandFamilies } from '../../src/fonts/graphicFonts.ts';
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

const unresolved = Symbol('unresolved font reference');

const literalFields = Symbol('literal object fields');

function readField(value: unknown, key: string | number): unknown[] {
  if (!value || typeof value !== 'object') return [unresolved];
  if (literalFields in value) return (value as { [literalFields]: (key: string) => unknown[] })[literalFields](String(key));
  return [Object.hasOwn(value, key) ? (value as Record<string | number, unknown>)[key] : undefined];
}

// Follow only the branch containing this exact binding, including renamed fields.
function bindingValues(pattern: t.Node, target: t.Identifier, initial: () => unknown[],
  resolve: (node: t.Node) => unknown[], remaining: number): unknown[] | undefined {
  if (remaining <= 0) return;
  if (pattern === target) return initial();
  if (pattern.type === 'AssignmentPattern') {
    const values = bindingValues(pattern.left, target, initial, resolve, remaining - 1);
    if (!values?.some(value => value === undefined || value === unresolved)) return values;
    return [...new Set([...values.filter(value => value !== undefined), ...resolve(pattern.right)])];
  }
  if (pattern.type !== 'ObjectPattern') return;
  for (const field of pattern.properties) {
    if (field.type !== 'ObjectProperty') continue;
    const key = staticKey(field.key, field.computed);
    const values = bindingValues(field.value, target, () => key === undefined
      ? [unresolved] : initial().flatMap(value => readField(value, key)), resolve, remaining - 1);
    if (values) return values;
  }
}

// This intentionally supports only data reads and simple value selection.
// Unknown conditions retain both possible branches. No template code is run.
function fontValues(node: t.Node, scope: NodePath['scope'], itemParameter: t.Node | undefined,
  props: object, depth = 0, budget = { remaining: 256 }): unknown[] {
  if (depth >= 12 || budget.remaining-- <= 0) return [unresolved];
  const resolve = (value: t.Node, context = scope) => fontValues(value, context, itemParameter, props, depth + 1, budget);
  const literal = staticKey(node, true);
  if (literal !== undefined) return [literal];
  if (node.type === 'BooleanLiteral') return [node.value];
  if (node.type === 'NullLiteral') return [null];
  if (node.type === 'ObjectExpression') return [{
    [literalFields](key: string) {
      // Resolve only the requested property. An opaque key or spread may override
      // earlier fields, so it does not establish that a field is missing.
      for (let i = node.properties.length - 1; i >= 0; i--) {
        const field = node.properties[i];
        if (field.type !== 'ObjectProperty') return [unresolved];
        const fieldKey = staticKey(field.key, field.computed);
        if (fieldKey === undefined) return [unresolved];
        if (String(fieldKey) === key) return resolve(field.value);
      }
      return [undefined];
    },
  }];
  if (node.type === 'Identifier') {
    const binding = scope.getBinding(node.name);
    if (!binding && node.name === 'undefined') return [undefined];
    if (binding?.constant) {
      const declaration = binding.path.node;
      const pattern = declaration.type === 'VariableDeclarator' ? declaration.id : itemParameter;
      const initial = () => declaration.type === 'VariableDeclarator'
        ? declaration.init ? resolve(declaration.init, binding.path.scope) : [unresolved]
        : [{ item: { props } }];
      if (pattern && (declaration.type === 'VariableDeclarator' || binding.kind === 'param')) {
        return bindingValues(pattern, binding.identifier, initial, value => resolve(value, binding.path.scope), 12 - depth)
          ?? [unresolved];
      }
    }
  }
  if (node.type === 'TemplateLiteral') {
    if (node.expressions.length > 8) return [unresolved];
    let result = node.quasis[0].value.cooked ?? '';
    for (const [index, expression] of node.expressions.entries()) {
      const values = resolve(expression);
      if (values.length !== 1 || !['string', 'number'].includes(typeof values[0])) return [unresolved];
      result += String(values[0]) + (node.quasis[index + 1].value.cooked ?? '');
    }
    return [result];
  }
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    const key = staticKey(node.property, node.computed);
    if (key !== undefined) return resolve(node.object).flatMap(value => {
      if (value === null || value === undefined) return [node.type === 'OptionalMemberExpression' && node.optional ? undefined : unresolved];
      return readField(value, key);
    });
  }
  if (node.type === 'LogicalExpression') {
    const values = resolve(node.left);
    const useRight = (value: unknown) => value !== unresolved
      && (node.operator === '||' ? !value : node.operator === '&&' ? !!value : value == null);
    const left = values.filter(value => !useRight(value));
    return values.some(value => value === unresolved || useRight(value)) ? [...new Set([...left, ...resolve(node.right)])] : left;
  }
  if (node.type === 'ConditionalExpression') {
    const tests = resolve(node.test);
    const consequent = tests.some(Boolean) ? resolve(node.consequent) : [];
    const alternate = tests.some(value => value === unresolved || !value) ? resolve(node.alternate) : [];
    return [...new Set([...consequent, ...alternate])];
  }
  return [unresolved];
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
      } else if (name === 'fontFamily' && entry.type === 'ObjectProperty' && entry.value.type === 'TemplateLiteral'
        && entry.value.expressions.length === 0) {
        checkHostProps({ style: { fontFamily: staticKey(entry.value, true) } });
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
  const families = new Set<string>();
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
        const entry = component.path.node.init;
        const parameter = entry && ('params' in entry) ? entry.params[0] : undefined;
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
            // JSX has been lowered to React.createElement. Resolve font values
            // at the use site so labels and unused constants do not count.
            if (node.type === 'ObjectProperty') {
              const key = staticKey(node.key, node.computed);
              if (key === 'fontFamily' || key === 'font-family' || key === 'font') {
                for (const value of fontValues(node.value, path.scope, parameter, props)) {
                  pushFamily(families, key === 'font' ? shorthandFamilies(value) : value);
                }
              }
            }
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
  // Neither the OGraf package nor the offline overlay registers the app's FontFaces.
  for (const family of families) {
    const dependency = graphicFontDependency(family);
    if (dependency) reasons.add('需由应用加载' + dependency);
  }
  if (reasons.size && guardedAccess) {
    throw new Error('动态属性需要原生渲染保护，无法安全转为视频（' + [...reasons].join('、') + '）');
  }
  return { name, body: result.code, guardedAccess, reasons: [...reasons] };
}
