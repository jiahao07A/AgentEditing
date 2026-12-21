import { iconPaths, type IconName } from '../components/icons';
import type { Row } from './importQueue';
import { normalizeMediaName } from './mediaImportConflict';

const paths = iconPaths;
export function icon(name: IconName, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  for (const [key, value] of Object.entries({
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    'aria-hidden': true,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.7,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  }))
    svg.setAttribute(key, String(value));
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

export const make = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text?: string) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
};

export const size = (n: number) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : n >= 1073741824
        ? (n / 1073741824).toFixed(2) + ' GB'
        : (n / 1048576).toFixed(2) + ' MB';

/** Tree state is local to a single dialog. Expand folders and page leaves on demand. */
export function createImportTree(rows: Row[], roots: Set<string>, isScanning: () => boolean, render: () => void, onRemove?: (name: string) => void) {
  const expanded = new Set<string>();
  function mark(box: HTMLInputElement, items: Row[]) {
    const n = items.reduce((s, r) => s + Number(r.selected), 0);
    box.checked = !!n && n === items.length;
    box.indeterminate = n > 0 && n < items.length;
    box.disabled = !items.length;
  }
  function select(items: Row[], value: boolean) {
    for (const r of items) r.selected = value;
    render();
  }
  const visibleCounts = new Map<string, number>();
  function branch(parent: HTMLElement, items: Row[], depth: number) {
    const children = new Map<string, Row[]>(),
      leaves: Row[] = [];
    for (const r of items) {
      const name = r.path[depth];
      if (!name) {
        leaves.push(r);
        continue;
      }
      if (!children.has(name)) children.set(name, []);
      children.get(name)!.push(r);
    }
    for (const [name, list] of children) {
      const path = list[0].path.slice(0, depth + 1).join('/');
      const details = make(parent, 'details'),
        summary = make(details, 'summary');
      summary.append(icon('chevronDown', 14));
      const box = make(summary, 'input');
      box.type = 'checkbox';
      box.setAttribute('aria-label', name);
      mark(box, list);
      box.onclick = (e) => e.stopPropagation();
      box.onchange = () => select(list, box.checked);
      summary.append(icon('folder'));
      make(summary, 'span', name);
      make(
        summary,
        'small',
        list.filter((r) => r.selected).length +
          ' / ' +
          list.length +
          '  ·  ' +
          size(list.reduce((n, r) => n + r.file.size, 0)),
      );
      if (!depth) {
        const remove = make(summary, 'button');
        remove.className = 'plain';
        remove.disabled = isScanning();
        remove.title = '移除 ' + name;
        remove.setAttribute('aria-label', remove.title);
        remove.append(icon('x', 14));
        remove.onclick = (e) => {
          e.preventDefault();
          roots.delete(normalizeMediaName(name));
          onRemove?.(name);
          for (const key of visibleCounts.keys())
            if (key === name || key.startsWith(name + '/')) visibleCounts.delete(key);
          for (const key of expanded) if (key === name || key.startsWith(name + '/')) expanded.delete(key);
          const keep = rows.filter((r) => r.path[0] !== name);
          rows.length = 0;
          for (const r of keep) rows.push(r);
          render();
        };
      }
      const content = make(details, 'div');
      const open = () => branch(content, list, depth + 1);
      details.open = expanded.has(path);
      if (details.open) open();
      details.ontoggle = () => {
        if (!details.isConnected) return;
        if (details.open) {
          expanded.add(path);
          if (!content.childElementCount) open();
        } else {
          expanded.delete(path);
          content.replaceChildren();
        }
      };
    }
    if (!leaves.length) return;
    const key = leaves[0].path.join('/');
    const pageSize = 200;
    let shown = 0;
    function append(limit: number) {
      for (; shown < Math.min(limit, leaves.length); shown++) addLeaf(parent, leaves[shown]);
      if (shown >= leaves.length) return;
      const more = make(
        parent,
        'button',
        '再显示 ' + Math.min(pageSize, leaves.length - shown) + ' 项（剩余 ' + (leaves.length - shown) + ' 项）',
      );
      more.type = 'button';
      more.onclick = () => {
        more.remove();
        visibleCounts.set(key, shown + pageSize);
        append(shown + pageSize);
      };
    }
    append(visibleCounts.get(key) ?? pageSize);
  }
  function addLeaf(parent: HTMLElement, r: Row) {
    const line = make(parent, 'label');
    line.className = 'row';
    const box = make(line, 'input');
    box.type = 'checkbox';
    box.checked = r.selected;
    box.onchange = () => select([r], box.checked);
    line.append(icon(r.kind === 'video' ? 'filePlay' : r.kind === 'audio' ? 'fileHeadphone' : 'image'));
    make(line, 'span', r.file.name);
    make(line, 'small', size(r.file.size));
    if (!r.path.length) {
      const remove = make(line, 'button');
      remove.type = 'button';
      remove.className = 'plain';
      remove.title = '移除 ' + r.file.name;
      remove.setAttribute('aria-label', remove.title);
      remove.append(icon('x', 14));
      remove.onclick = (event) => {
        event.preventDefault();
        const index = rows.indexOf(r);
        if (index >= 0) rows.splice(index, 1);
        render();
      };
    }
  }

  function clearTree() {
    expanded.clear();
    visibleCounts.clear();
  }

  return { branch, select, mark, clearTree };
}
