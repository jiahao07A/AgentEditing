import { useEffect, useReducer, useState } from 'react';
import { activeTimeline } from '../../editor/types';
import { reviewClip } from '../../editor/sharedPlacement';
import { listVersions, type ProjectVersion } from '../../persist/versionStore';
import { restoreRound } from '../../agent/broll/commit';
import { revoke, subscribeTask, taskFor } from '../../agent/broll/task';
import { showAppToast } from '../../ui/appToast';
import type { ChatPanelController } from './chatPanelController';
import './broll-results.css';

/** Only appears after a tool call or when reopening a project with a recoverable round. */
export function BrollResults({ controller }: { controller: ChatPanelController }) {
  const { props, composer, agent } = controller;
  const { ctx, projectId } = props;
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const [version, setVersion] = useState<ProjectVersion>();
  useEffect(() => subscribeTask(projectId, refresh), [projectId]);
  const task = taskFor(projectId);
  const timeline = activeTimeline(ctx.getDoc());
  const rounds = timeline.items.flatMap((i) => (i.broll ? [i.broll.task] : [])).join(',');
  useEffect(() => {
    let live = true;
    setVersion(undefined);
    if (rounds)
      void listVersions(projectId).then((versions) => {
        if (live) setVersion(versions.find((v) => v.broll && rounds.split(',').includes(v.broll.task)));
      });
    return () => {
      live = false;
    };
  }, [projectId, rounds, task?.status]);
  if (!task && !version) return null;
  const pending = !!task && !task.submitted && (!task.sealed || task.shots.some((x) => x.plan));
  const edit = (id: string, op: 'lock' | 'remove') => {
    try {
      ctx.commands.applyDoc(reviewClip(ctx.getDoc(), id, op));
    } catch (e) {
      showAppToast(String(e), { error: true });
    }
  };
  const follow = (request: string) => {
    composer.setInput((prev) => (prev.trim() ? prev + '\n' + request : request));
    composer.taRef.current?.focus();
  };
  const gaps = task?.shots.filter((s) => s.state === '待补') ?? [];
  const clips = timeline.items.filter((i) => i.broll?.task === version?.broll?.task && !!i.broll);
  return (
    <section className="cc-proposal cc-broll-results" aria-label="配片结果">
      <strong>配片结果</strong>
      {task && (
        <small>
          {task.scope.external ? '外部 MCP' : '内置 Agent'} · {task.scope.auto ? '自动应用' : '手动审批'} ·{' '}
          {task.status}
        </small>
      )}
      {task && (
        <details>
          <summary>
            {task.shots.filter((s) => s.state === '已应用').length} 已应用 ·{' '}
            {task.shots.filter((s) => s.state === '保留').length} 保留 · {gaps.length} 待补
          </summary>
          {[...task.shots]
            .sort((a, b) => Number(b.state === '待补') - Number(a.state === '待补'))
            .map((s) => {
              const plan = s.plan;
              return (
                <details key={s.id}>
                  <summary>
                    {s.state} · {s.id} · {s.line}
                  </summary>
                  <small>
                    时间线 [{s.from}, {s.to}) 帧 · {s.reason}
                  </small>
                  {plan && (
                    <small>
                      {plan.select.name} · 源 [{plan.sourceIn}, {plan.sourceIn + s.to - s.from}) · 静音
                    </small>
                  )}
                  <small>
                    已看 {s.seen.size} 个候选 · 试放 {s.attempts} 次
                  </small>
                  {s.observations.map((text, i) => (
                    <small key={i}>{text}</small>
                  ))}
                  {s.candidates
                    .filter((c) => s.seen.has(c.key) && c.select.id !== plan?.select.id)
                    .slice(0, 2)
                    .map((c) => (
                      <small key={c.key}>备选 · {c.select.name}</small>
                    ))}
                  {[s.sourceProof, s.before, s.after].map(
                    (v, i) =>
                      v && (
                        <div key={i}>
                          <small>
                            {['原片', '原画', '试放'][i]} · {v.frames.join(' / ')}
                          </small>
                          {v.__images.map((image, j) => (
                            <img key={j} alt="复核帧" src={'data:image/jpeg;base64,' + image.base64} />
                          ))}
                        </div>
                      ),
                  )}
                  <button onClick={() => props.onSeek?.(s.from)}>定位</button>
                  {plan && !agent.running && s.state === '已应用' && (
                    <>
                      <button
                        onClick={() => follow('只换镜头「' + s.id + '」，排除精选「' + plan.select.name + '」。')}
                      >
                        排除此段
                      </button>
                      <button
                        onClick={() =>
                          follow('只换镜头「' + s.id + '」，排除精选「' + plan.select.name + '」所在原片。')
                        }
                      >
                        排除原片
                      </button>
                    </>
                  )}
                </details>
              );
            })}
        </details>
      )}
      {pending && <button onClick={() => revoke(projectId)}>撤回本轮授权</button>}
      {!pending && !agent.running && (
        <>
          {!!gaps.length && (
            <button onClick={() => follow('仅补上轮配片的空缺，保留已经通过的镜头和主动留白。')}>仅补空缺</button>
          )}
          {!!clips.length && (
            <details>
              <summary>已剪镜头 · {clips.length}</summary>
              {clips.map((i) => (
                <div key={i.id}>
                  <small>
                    {i.broll!.shot} · {i.broll!.line} · {i.name}
                  </small>
                  <button onClick={() => props.onSeek?.(i.startFrame)}>定位</button>
                  <button onClick={() => edit(i.id, 'lock')}>{i.broll!.locked ? '解锁' : '锁定'}</button>
                  {!i.broll!.locked && (
                    <>
                      <button onClick={() => follow('只换镜头「' + i.broll!.shot + '」的补画面，保留落点。')}>
                        只换这段
                      </button>
                      <button onClick={() => edit(i.id, 'remove')}>退回原画</button>
                    </>
                  )}
                </div>
              ))}
            </details>
          )}
          {version && (
            <button
              onClick={() => {
                try {
                  ctx.commands.applyDoc(restoreRound(ctx.getDoc(), version));
                  revoke(projectId);
                  showAppToast('已撤回本轮配片');
                } catch (e) {
                  showAppToast(String(e), { error: true });
                }
              }}
            >
              撤回本轮 · {version.broll?.shots.join('、')}
            </button>
          )}
        </>
      )}
    </section>
  );
}
