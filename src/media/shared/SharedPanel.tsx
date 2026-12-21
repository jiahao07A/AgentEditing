import { useEffect, useRef, useState } from 'react';
import { addSource, checkBins, emptyBins, licensed, type Select, type SharedBins } from '../../../shared/shared-bins';
import { activeTimeline, type MediaAsset } from '../../editor/types';
import { compatible, usableRange } from '../../editor/sharedPlacement';
import { setMediaAssetDrag } from '../drag';
import { assetIdsFromFolderDrop } from '../folderDrop';
import { folderPath } from '../mediaPoolFormat';
import { inspectSources, readBins, saveBins, type Status } from './client';
import { useSharedWorkspace } from './workspace';
import { importToBins } from './import';
import { Preview, SelectEditor } from './SelectEditor';
import { ProjectLicense } from './ProjectLicense';
import { FolderActions } from './FolderActions';
import './shared.css';

export function SharedTabs({
  shared,
  open,
  selected,
}: {
  shared: boolean;
  open(ids: string[] | null): void;
  selected: MediaAsset[];
}) {
  return (
    <div className="sb-tabs">
      <button aria-pressed={!shared} onClick={() => open(null)}>
        本工程
      </button>
      <button
        aria-pressed={shared}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          open(assetIdsFromFolderDrop(event));
        }}
        onClick={() => open([])}
      >
        共享媒体夹
      </button>
      {!shared && selected.length === 1 && <ProjectLicense key={selected[0]!.id} asset={selected[0]!} />}
      {!shared && selected.length > 0 && (
        <button onClick={() => open(selected.map((a) => a.id))}>收录所选 ({selected.length})</button>
      )}
    </div>
  );
}

interface Props {
  assets: MediaAsset[];
  fps: number;
  used: ReadonlySet<string>;
  collectIds: string[];
  clearCollect(): void;
}
export function SharedPanel({ assets, fps, used, collectIds, clearCollect }: Props) {
  const workspace = useSharedWorkspace();
  const [bins, setBins] = useState(emptyBins);
  const [status, setStatus] = useState<Status>({});
  const [error, report] = useState<string | null>(null);
  const [folder, open] = useState<string>();
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const [condition, setCondition] = useState('');
  const [min, setMin] = useState('');
  const [archive, setArchive] = useState(false);
  const [edit, setEdit] = useState<Select>();
  const [preview, show] = useState('');
  const [checked, check] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const lifetime = useRef(new AbortController());
  const current = bins.folders.find((f) => f.id === folder);
  const path = current ? folderPath(current, bins.folders) : '根目录';
  const doc = workspace?.getDoc();
  const tl = doc && activeTimeline(doc);
  const item = tl?.items.find((i) => i.id === tl.selectedId);
  const byId = new Map(bins.sources.map((s) => [s.id, s]));
  const fail = (e: unknown) => report(e instanceof Error ? e.message : String(e));
  const refresh = () => {
    report(null);
    void readBins().then(setBins).catch(fail);
  };
  useEffect(() => {
    lifetime.current = new AbortController();
    refresh();
    return () => lifetime.current.abort();
  }, []);
  useEffect(() => {
    let live = true;
    void inspectSources(bins.sources.map((s) => s.asset.src))
      .then((next) => {
        if (live) setStatus(next);
      })
      .catch(fail);
    return () => {
      live = false;
    };
  }, [bins]);
  async function change(mutate: (next: SharedBins) => void) {
    if (busy) return;
    setBusy(true);
    report(null);
    try {
      const next = structuredClone(bins);
      mutate(next);
      checkBins(next);
      setBins(await saveBins(next));
      setEdit(undefined);
      clearCollect();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  function collectItem(next: SharedBins) {
    const asset = assets.find((a) => a.id === item?.sourceAssetId);
    if (!asset || !item || item.src !== asset.src) throw Error('无法确认该片段的原片');
    addSource(next, asset, fps, folder, asset.kind === 'image' ? undefined : usableRange(item, fps));
  }
  function folderOptions() {
    return (
      <>
        <option value="">根目录</option>
        {bins.folders.map((f) => (
          <option key={f.id} value={f.id}>
            {folderPath(f, bins.folders)}
          </option>
        ))}
      </>
    );
  }
  const cards = bins.selects.flatMap((s) => {
    const source = byId.get(s.source);
    if (!source || !!s.archived !== archive || (folder && s.folder !== folder)) return [];
    const a = source.asset;
    const online = status[a.src]?.stamp === source.stamp;
    const inUse = assets.some((x) => compatible(x, source) && used.has(x.id));
    if (
      (kind && a.kind !== kind) ||
      Number(min) > s.outSec - s.inSec ||
      ![s.name, s.tags, s.purpose, a.name, s.origin].join(' ').toLowerCase().includes(filter.toLowerCase()) ||
      (condition === 'used' && !inUse) ||
      (condition === 'unused' && inUse) ||
      (condition === 'online' && !online) ||
      (condition === 'offline' && online) ||
      (condition === 'landscape' && !((a.width ?? 0) > (a.height ?? 0))) ||
      (condition === 'portrait' && !((a.width ?? 0) < (a.height ?? 0)))
    )
      return [];
    return [{ s, source, a, online, inUse }];
  });
  const visible = cards.map((c) => c.s.id);
  const chosen = checked.filter((id) => visible.includes(id));
  const editSource = edit && byId.get(edit.source);
  return (
    <section className="sb" aria-label="共享媒体夹">
      {error && (
        <div role="alert">
          {error} <button onClick={refresh}>刷新</button>
        </div>
      )}
      {edit && editSource ? (
        <SelectEditor
          key={edit.id}
          source={editSource}
          initial={edit}
          cancel={() => setEdit(undefined)}
          save={(next) =>
            void change((b) => {
              const idx = b.selects.findIndex((s) => s.id === next.id);
              if (idx < 0) b.selects.push(next);
              else b.selects[idx] = next;
            })
          }
        />
      ) : (
        <>
          <FolderActions
            folder={current}
            refresh={refresh}
            moveOptions={folderOptions()}
            importHere={() =>
              void importToBins(bins, folder, path, fps, lifetime.current.signal, setBins, report).catch(fail)
            }
            collect={item ? () => void change(collectItem) : undefined}
            move={(parent) =>
              void change((b) => {
                b.folders.find((f) => f.id === folder)!.parentId = parent;
              })
            }
            saveName={(name, rename) =>
              void change((b) => {
                if (rename) b.folders.find((f) => f.id === folder)!.name = name;
                else b.folders.push({ name, id: crypto.randomUUID(), parentId: folder });
              })
            }
          >
            <select
              aria-label="共享夹"
              value={folder ?? ''}
              onChange={(e) => {
                open(e.target.value || undefined);
                check([]);
              }}
            >
              {folderOptions()}
            </select>
          </FolderActions>
          {collectIds.length > 0 && (
            <div className="sb-row">
              <button
                className="sb-primary"
                onClick={() =>
                  void change((b) => {
                    for (const a of assets.filter((x) => collectIds.includes(x.id))) addSource(b, a, fps, folder);
                  })
                }
              >
                将 {collectIds.length} 项收录至 {path}
              </button>
              <button onClick={clearCollect}>取消</button>
            </div>
          )}
          <div className="sb-row">
            <input
              aria-label="搜索精选"
              placeholder="名称、标签、用途"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <select aria-label="类型" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">类型</option>
              <option value="video">视频</option>
              <option value="image">图片</option>
              <option value="audio">音频</option>
            </select>
          </div>
          <div className="sb-row">
            <select aria-label="状态" value={condition} onChange={(e) => setCondition(e.target.value)}>
              <option value="">全部状态</option>
              <option value="online">在线</option>
              <option value="offline">离线或换版</option>
              <option value="used">已使用</option>
              <option value="unused">未使用</option>
              <option value="portrait">竖屏</option>
              <option value="landscape">横屏</option>
            </select>
            <input placeholder="最短秒数" type="number" min={0} value={min} onChange={(e) => setMin(e.target.value)} />
            <button
              aria-pressed={archive}
              onClick={() => {
                setArchive(!archive);
                check([]);
              }}
            >
              {archive ? '返回精选' : '归档'}
            </button>
          </div>
          <small>
            {cards.length} 项 · 已选 {chosen.length} 项 · 拖到轨道可直接放置
          </small>
          {chosen.length > 0 && (
            <div className="sb-row">
              <button onClick={() => check([])}>清除选择</button>
              <select
                aria-label="移动精选"
                value="-"
                onChange={(e) =>
                  void change((b) => {
                    for (const s of b.selects) if (chosen.includes(s.id)) s.folder = e.target.value || undefined;
                  })
                }
              >
                <option value="-" disabled>
                  移动到…
                </option>
                {folderOptions()}
              </select>
            </div>
          )}
          {!cards.length && (
            <div className="sb-empty">
              暂无匹配的精选
              <br />
              从本工程多选收录，或直接导入原片。
            </div>
          )}
          {cards.map(({ s, source, a, online, inUse }) => (
            <article key={s.id}>
              <div className="sb-row">
                <input
                  type="checkbox"
                  aria-label={'选择 ' + s.name}
                  checked={checked.includes(s.id)}
                  onChange={(e) => check(e.target.checked ? [...checked, s.id] : checked.filter((id) => id !== s.id))}
                />
                <strong
                  draggable={online && !archive}
                  title={s.name}
                  onDragStart={(e) => setMediaAssetDrag(e, { ...a, id: 'shared-select:' + s.id })}
                >
                  {s.name}
                </strong>
                <small className={online ? 'sb-ok' : 'sb-warn'}>
                  {online ? '在线' : status[a.src] ? '已换版' : '离线'}
                </small>
              </div>
              <small>
                {source.reference ? '引用原片' : '库内副本'} · {a.width ? a.width + '×' + a.height : '音频'} ·{' '}
                {(s.outSec - s.inSec).toFixed(2)} 秒 · {inUse ? '已用' : '未用'}
              </small>
              <small>
                源 {s.inSec.toFixed(2)}–{s.outSec.toFixed(2)} 秒 · {licensed(s) ? '已核许可' : '待核许可'} {s.tags}
              </small>
              {preview === s.id && online && <Preview source={source} s={s} />}
              <div className="sb-row">
                <button disabled={!online} onClick={() => show(preview === s.id ? '' : s.id)}>
                  {preview === s.id ? '收起' : '循环预览'}
                </button>
                {!archive && (
                  <button disabled={!online} onClick={() => workspace?.drop(s.id)}>
                    加入本工程
                  </button>
                )}
                <button onClick={() => setEdit(s)}>编辑</button>
              </div>
              <details>
                <summary>来源、使用位置与更多操作</summary>
                <small>
                  {a.sourceFilename ?? a.name} · {s.origin || '未注明来源'} · {s.author} · {s.license} {s.checked}
                </small>
                <small>
                  {s.portable ? '可随工程分发' : '未许可分发原片'} · {s.purpose}
                </small>
                {doc?.timelines.flatMap((t) =>
                  t.items
                    .filter((i) => i.src === a.src)
                    .map((i) => (
                      <small key={t.id + i.id}>
                        {t.name} · 时间线 {i.startFrame}–{i.startFrame + i.durationInFrames} 帧 · 源 {i.srcInFrame ?? 0}{' '}
                        帧起
                      </small>
                    )),
                )}
                <div className="sb-row">
                  {!archive && (
                    <button onClick={() => setEdit({ ...s, id: crypto.randomUUID(), name: s.name + ' · 精选' })}>
                      另存选段
                    </button>
                  )}
                  <button
                    onClick={() =>
                      void change((b) => {
                        b.selects.find((x) => x.id === s.id)!.archived = !archive;
                      })
                    }
                  >
                    {archive ? '还原' : '归档'}
                  </button>
                  {s.folder && (
                    <button
                      onClick={() =>
                        void change((b) => {
                          b.selects.find((x) => x.id === s.id)!.folder = undefined;
                        })
                      }
                    >
                      移出此夹
                    </button>
                  )}
                </div>
                {!online && <small>请重连原盘后刷新。不同版本请另行收录，原工程不会被替换。</small>}
              </details>
            </article>
          ))}
        </>
      )}
    </section>
  );
}
