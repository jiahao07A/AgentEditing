import { cutDependencies } from './evidence';
import type { AnyAction } from '../../editor/store';
import type { ProjectDoc } from '../../editor/types';
import { placeShared } from '../../editor/sharedPlacement';
import { listVersions, prepareBrollVersion, type ProjectVersion } from '../../persist/versionStore';
import { loadProject, migrateProjectDoc } from '../../persist/projectStore';
import { requestEntry } from '../../persist/sharedKvRequests';
import { projectStoreRemoteAvailable } from '../../persist/projectStoreTransport';
import { revisionOf } from '../external-edit-session';
import { assertCurrent, assertPlacement, taskFor, verifySources } from './task';

function normalized(doc: ProjectDoc) {
  const value = migrateProjectDoc(doc);
  if (!value) throw Error('工程无法恢复');
  return revisionOf({
    ...value,
    timelines: value.timelines.map((timeline) => ({ ...timeline, selectedId: null, selectedIds: [] })),
  });
}

async function checkpointFor(project: string, id: string) {
  if (!projectStoreRemoteAvailable()) return (await listVersions(project)).find((v) => v.id === id);
  const entry = await requestEntry('versions:' + project);
  if (!entry.found || !Array.isArray(entry.value)) return;
  return entry.value.find((v: ProjectVersion) => v?.id === id) as ProjectVersion | undefined;
}

export function restoreRound(doc: ProjectDoc, version: ProjectVersion) {
  const matches = (value: ProjectDoc, hash: string) =>
    normalized(value) === hash || revisionOf(migrateProjectDoc(value) ?? value) === hash;
  if (!version.broll || !matches(doc, version.broll.after) || !matches(version.doc, version.broll.before))
    throw Error('本轮后有其他修改或恢复点不可用，保留当前工程。请在版本历史中比较。');
  return version.doc;
}

export async function prepareWrite(project: string, before: ProjectDoc, result: ProjectDoc, actions: AnyAction[]) {
  const task = taskFor(project);
  if (!task || !task.sealed || task.submitted) throw Error('配片授权已过期或结果待核对，请勿重复提交');
  const t = task;
  const plans = actions.map((a) => {
    if (a.type !== 'tl.broll' || a.plan.task !== t.id || a.plan.project !== project) throw Error('禁止合并其他任务');
    const shot = t.shots.find((s) => s.id === a.plan.shot);
    if (!shot?.plan || !shot.proof || shot.state !== '已核实' || JSON.stringify(shot.plan) !== JSON.stringify(a.plan))
      throw Error('镜头或复核结果已变化');
    assertPlacement(t.scope, a.plan);
    return a.plan;
  });
  if (t.shots.some((s) => s.group && plans.some((p) => p.group === s.group) && !plans.some((p) => p.shot === s.id)))
    throw Error('请同时批准同组的所有镜头');
  for (const plan of plans) {
    const shot = t.shots.find((s) => s.id === plan.shot)!;
    if (!shot.cuts || cutDependencies(plan, plans).some((key) => !shot.cuts!.includes(key)))
      throw Error('批准组合改变了切点，请重新核对画面');
  }
  const expected = plans.reduce((doc, p) => placeShared(doc, p), before);
  const choices = t.candidates.filter((c) => plans.some((p) => p.select.id === c.select.id));
  const record = {
    task: t.id,
    before: normalized(before),
    after: normalized(expected),
    shots: plans.map((p) => p.shot),
  };
  if (normalized(result) !== record.after || record.before === record.after) throw Error('配片差异不符合预期');
  async function check() {
    assertCurrent(t, before);
    await verifySources(t, choices);
    assertCurrent(t, before);
  }
  await check();
  const version = await prepareBrollVersion(project, before, record, t.retryVersion);
  const read = await checkpointFor(project, version.id);
  if (!read || read.broll?.task !== t.id || read.broll.after !== record.after || normalized(read.doc) !== record.before)
    throw Error('无法核实回撤点，已停止写入');
  t.version = version.id;
  return {
    async check() {
      await check();
      if (t.submitted) throw Error('配片已提交，禁止重复写入');
    },
    begin() {
      if (t.submitted) throw Error('配片已提交，禁止重复写入');
      t.retryVersion = undefined;
      t.submitted = true;
      t.status = '正在写入，等待工程回读';
      t.notify();
    },
    async verify() {
      const actual = projectStoreRemoteAvailable()
        ? migrateProjectDoc((await requestEntry('project:' + project)).value)
        : await loadProject(project);
      if (actual && normalized(actual) === record.before) {
        t.retryVersion = version.id;
        t.submitted = false;
        t.status = '已核对工程，配片尚未写入，可重新审批';
        t.notify();
        return false;
      }
      const checkpoint = await checkpointFor(project, version.id);
      if (
        !actual ||
        normalized(actual) !== record.after ||
        !checkpoint ||
        checkpoint.broll?.after !== record.after ||
        normalized(checkpoint.doc) !== record.before
      ) {
        t.status = '写入结果或回撤点未确认，请重新打开工程核对，勿重复提交';
        t.notify();
        throw Error(t.status);
      }
      return true;
    },
    async reconcileRollback() {
      try {
        if (!(await this.verify())) {
          t.status = '已确认工程回滚，可重新审批';
          t.notify();
          return;
        }
      } catch {
        // Keep blocking retries for concurrent edits and uncertain saves.
      }
      t.status = '工程或会话结果待核对，请重新打开工程，勿重复提交';
      t.notify();
    },
    confirmed() {
      t.afterRevision = revisionOf(result);
      t.status = '工程回读已确认，可整轮撤回';
      for (const s of t.shots) if (s.plan) s.state = record.shots.includes(s.id) ? '已应用' : '未批准';
      t.notify();
    },
  };
}
