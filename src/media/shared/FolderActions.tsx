import { useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { MediaFolder } from '../../editor/types';
import { Icon } from '../../components/icons';
import { useAssetMenu } from '../useAssetMenu';
import { PromptDialog } from '../MediaPoolDialogs';

interface Props {
  folder?: MediaFolder;
  children: ReactNode;
  moveOptions: ReactNode;
  saveName(name: string, rename: boolean): void;
  move(parent?: string): void;
  collect?: () => void;
  refresh(): void;
  importHere(): void;
}

export function FolderActions({ folder, children, moveOptions, saveName, move, collect, refresh, importHere }: Props) {
  const menu = useAssetMenu();
  const [action, setAction] = useState<'new' | 'rename'>();
  const [name, setName] = useState('');
  function open(e: MouseEvent<HTMLElement>) {
    e.preventDefault();
    menu.open('shared', e.currentTarget, e.type === 'contextmenu' ? { x: e.clientX, y: e.clientY } : undefined);
  }
  function edit(rename: boolean) {
    menu.close();
    setName(rename ? (folder?.name ?? '') : '');
    setAction(rename ? 'rename' : 'new');
  }
  const submit = () => {
    if (!name.trim() || !action) return;
    saveName(name.trim(), action === 'rename');
    setAction(undefined);
  };
  return (
    <>
      <div className="sb-row" onContextMenu={open}>
        {children}
        <button className="cc-media-icon" aria-label="新建共享夹" title="新建共享夹" onClick={() => edit(false)}>
          <Icon name="folderPlus" size={18} />
        </button>
        <button
          className="cc-media-icon"
          aria-label="共享夹操作"
          title="共享夹操作"
          aria-expanded={!!menu.position}
          onClick={open}
        >
          <Icon name="more" size={18} />
        </button>
        <button className="sb-primary" onClick={importHere}>
          导入素材
        </button>
      </div>
      {menu.position &&
        createPortal(
          <>
            <div
              style={{ position: 'fixed', inset: 0, zIndex: 999 }}
              onPointerDown={() => menu.close(true)}
              onContextMenu={(e) => e.preventDefault()}
            />
            <div
              className="cc-media-popover cc-media-toolbar-menu-fixed"
              style={{ ...menu.position, width: 152 }}
              role="group"
              aria-label="共享夹操作"
            >
              <button onClick={() => edit(false)}>新建共享夹</button>
              {folder && (
                <>
                  <button onClick={() => edit(true)}>重命名</button>
                  <select
                    aria-label="移动共享夹"
                    value="-"
                    onChange={(e) => {
                      menu.close();
                      move(e.target.value || undefined);
                    }}
                  >
                    <option disabled value="-">
                      移动到…
                    </option>
                    {moveOptions}
                  </select>
                </>
              )}
              {collect && (
                <button
                  title="只保存原片和选段，不复制变速、字幕或特效"
                  onClick={() => {
                    menu.close();
                    collect();
                  }}
                >
                  收录时间线所选片段
                </button>
              )}
              <button
                onClick={() => {
                  menu.close();
                  refresh();
                }}
              >
                刷新
              </button>
            </div>
          </>,
          document.body,
        )}
      {action &&
        createPortal(
          <PromptDialog
            prompt={{ title: action === 'new' ? '新建共享夹' : '重命名共享夹', initialValue: '', onSubmit: submit }}
            promptValue={name}
            onPromptValue={setName}
            onSubmitPrompt={submit}
            onClosePrompt={() => setAction(undefined)}
          />,
          document.body,
        )}
    </>
  );
}
