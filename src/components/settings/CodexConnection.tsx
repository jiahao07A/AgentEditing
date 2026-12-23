import { useEffect, useRef, useState } from 'react';
import { handoffText, type CodexHandoff, type HandoffTask } from '../../../shared/codex-handoff';
import {
  blockedHandoffTools, codexLaunchIssue, devMcpVariable, installedMcpVariable,
  type CodexReport, type ConnectionCheck, type ConnectionProbe,
} from '../../../shared/mcp-connection';
import { theme } from '../../theme';
import { useT } from '../../i18n/locale';
import { useBridgeWindow } from '../../agent/external-bridge-window';

const states = {
  missing: '未配置', matching: '匹配', different: '配置冲突', disabled: '已禁用', unknown: '未确认',
};
const tasks: Record<HandoffTask, string> = {
  check: '检查连接', inspect: '只读了解工程', broll: '口播配片', custom: '自定义任务',
};
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 } as const;
const panel = { display: 'grid', gap: 10, padding: 14, border: '1px solid ' + theme.borderLight,
  borderRadius: 9, background: theme.panelAlt, fontSize: 12, lineHeight: 1.55, color: theme.text } as const;
const primary = { background: theme.accent, color: theme.onAccent, borderRadius: 5, padding: '5px 10px', border: 0 };

async function request<T>(action: string, fields: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/external-agent/connection', {
    signal, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...fields }),
  });
  if (!response.ok) throw Error('Connection check failed');
  return response.json();
}

export function CodexConnection({ dev, endpoint, projectId, projectName }: {
  dev: boolean; endpoint: string; projectId?: string; projectName?: string;
}) {
  const t = useT();
  const desktop = window.openChatCutDesktop;
  const [handler, setHandler] = useState<boolean>();
  const [workspace, setWorkspace] = useState<string>();
  const [report, setReport] = useState<CodexReport>();
  const [probe, setProbe] = useState<ConnectionProbe>();
  const [task, setTask] = useState<HandoffTask>(projectId ? 'custom' : 'check');
  const [check, setCheck] = useState<ConnectionCheck & { scope: string }>();
  const [verified, setVerified] = useState<{ at: number; scope: string; codex: boolean }>();
  const [notice, setNotice] = useState('');
  const [inspecting, setInspecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const opening = useRef(false);
  const visible = useRef(false);
  const alias = dev ? 'agentediting-dev' : 'openchatcut';
  const variable = dev ? devMcpVariable : report?.global === 'matching' && report.globalVariable
    ? report.globalVariable : installedMcpVariable;
  const checkOnly = task === 'check';
  const handoff: CodexHandoff = checkOnly ? { dev, task, checkId: check?.checkId } : { dev, task, projectId, instanceId: probe?.instanceId };
  const bridge = useBridgeWindow(projectId);
  const activeEditor = bridge?.ready ? bridge.editorId : undefined;
  const here = !!activeEditor && activeEditor === probe?.editorId;
  const canAct = checkOnly ? !!check : here && !!probe?.online && !!probe.manualReviewAvailable;
  // Keep this snapshot local. Never send a workspace path or the registration
  // report to an external client in the one-time instruction.
  const scope = JSON.stringify([endpoint, probe?.instanceId, workspace, report]);
  const proof = verified?.scope === scope ? verified : undefined;
  const blocked = blockedHandoffTools(report, task);
  const launchIssue = codexLaunchIssue(report, workspace, task, !!proof?.codex);
  const missing = (workspace ? report?.workspace : report?.global) === 'missing';
  const desktopAvailable = !!desktop?.openCodex && handler !== false;
  const offerCheck = desktopAvailable && !!probe?.ready && !inspecting
    && (checkOnly || (!proof?.codex && canAct && !blocked.length))
    && !codexLaunchIssue(report, workspace, 'check', false);
  const editDisabled = busy || !canAct || inspecting || !!launchIssue;
  let text = '';
  try { text = handoffText(handoff); } catch { /* no active check or unsupported project identifier */ }

  useEffect(() => {
    let active = true;
    visible.current = true;
    const abort = new AbortController();
    void desktop?.detectCodex?.().then(x => { if (active) setHandler(x); }).catch(() => {});
    void request<ConnectionProbe>('probe', { projectId }, abort.signal).then(x => {
      if (active) setProbe(x);
    }).catch(() => { if (active) setProbe({ ready: false, error: 'unreachable' }); });
    void request<CodexReport>('inspect', { workspace }, abort.signal).then(x => {
      if (active) setReport(x);
    }).catch(() => { if (active) setNotice('配置检查失败，未写入。请重新检测。'); })
      .finally(() => { if (active) setInspecting(false); });
    return () => { active = false; visible.current = false; abort.abort(); };
  }, [desktop, projectId, refresh, workspace, activeEditor]);

  useEffect(() => {
    if (!verified) return;
    const timer = window.setTimeout(() => setVerified(undefined), Math.max(0, verified.at + 180_000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [verified]);

  useEffect(() => {
    if (!check) return;
    let active = true;
    let timer: number;
    async function poll() {
      if (!active || !check) return;
      try {
        const status = await request<{ state: string; verifiedAt?: number; codex?: boolean }>('poll', { handle: check.handle });
        if (!active) return;
        if (status.state === 'verified' && status.verifiedAt) {
          setVerified({ at: status.verifiedAt, scope: check.scope, codex: status.codex === true });
          setNotice('');
        }
        if (status.state !== 'waiting') {
          if (status.state === 'expired') setNotice('验证已过期，请重新生成检查指令。');
          setCheck(undefined);
          return;
        }
        timer = window.setTimeout(poll, 2000);
      } catch {
        if (active) { setCheck(undefined); setNotice('验证中断，请重新检测。'); }
      }
    }
    timer = window.setTimeout(poll, 1500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [check]);

  function reload() {
    setInspecting(true);
    setReport(undefined);
    setVerified(undefined);
    setCheck(undefined);
    setProbe(undefined);
    setNotice('');
    setRefresh(n => n + 1);
  }

  async function confirmLaunch(nextTask: HandoffTask) {
    const latest = await request<CodexReport>('inspect', { workspace });
    if (!visible.current) return false;
    if (JSON.stringify(latest) !== JSON.stringify(report)) {
      setReport(latest);
      setVerified(undefined);
      setCheck(undefined);
      setNotice('Codex 配置已变化，请核对后再交接。');
      return false;
    }
    const problem = codexLaunchIssue(latest, workspace, nextTask, !!proof?.codex && proof.at + 180_000 > Date.now());
    if (problem) setNotice(problem);
    return !problem;
  }

  async function perform(action: 'apply' | 'undo' | 'begin' | 'copy' | 'launch' | 'verify' | 'choose') {
    if (opening.current) return;
    if (action === 'verify' && !offerCheck) return;
    if (action === 'launch' && (checkOnly || editDisabled || !text)) return;
    opening.current = true;
    setBusy(true);
    setNotice(action === 'verify' || action === 'launch' ? '正在请求打开 Codex…' : '');
    try {
      if (action === 'choose') {
        const path = await desktop?.chooseCodexWorkspace();
        if (path) { setWorkspace(path); reload(); }
      } else if (action === 'begin' || action === 'verify') {
        if (action === 'verify' && !await confirmLaunch('check')) return;
        const pending = check?.scope === scope && check.expiresAt > Date.now()
          ? check : { ...await request<ConnectionCheck>('begin'), scope };
        if (!visible.current) return;
        setVerified(undefined);
        setCheck(pending);
        if (action === 'verify') {
          // Never pass the task draft, polling handle or project identity to a setup check.
          const verification: CodexHandoff = { dev, task: 'check', checkId: pending.checkId };
          if (!desktop || !await desktop.openCodex(verification, workspace)) throw Error('Cannot launch');
          setNotice('已请求打开 Codex，仅预填连接检查。请核对并发送，验证后返回这里继续。');
        }
      } else if (action === 'copy' || action === 'launch') {
        if (!text || !canAct) return;
        if (action === 'launch' && !await confirmLaunch(task)) return;
        if (!checkOnly) {
          const latest = await request<ConnectionProbe>('readiness', { projectId });
          if (!visible.current) return;
          if (!latest.instanceId || latest.instanceId !== handoff.instanceId) {
            reload();
            setNotice('服务已重启或切换，请核对实例并重新交接。');
            return;
          }
          if (window.location.hash !== '#/editor/' + projectId) {
            setNotice('工程已切换，请从当前工程重新打开接入面板。');
            return;
          }
          setProbe(current => current && { ...current, editorId: latest.editorId, online: latest.online, manualReviewAvailable: latest.manualReviewAvailable });
          if (!latest.online || !latest.manualReviewAvailable) {
            setNotice('工程已断开或缺少审核工具，请打开目标工程后重新检测。');
            return;
          }
          if (!activeEditor || activeEditor !== latest.editorId) {
            setNotice('当前工程由其他窗口接收提案，请先核对窗口。');
            return;
          }
        } else if (!check || check.expiresAt <= Date.now()) {
          setCheck(undefined);
          setNotice('验证已过期，请重新生成检查指令。');
          return;
        }
        if (action === 'copy') {
          await navigator.clipboard.writeText(text);
          setNotice('指令已复制，请在目标客户端核对并发送。');
        } else {
          if (!desktop || !await desktop.openCodex(handoff, workspace)) throw Error('Cannot launch');
          setNotice('已请求打开 Codex，请核对内容并自行发送。');
        }
      } else if (report) {
        const creating = report.userCredential === 'missing';
        const result = await request<CodexReport>(action, {
          workspace, revision: report.revision, expectedAction: report.action, expectedCredential: report.userCredential,
        });
        setReport(result);
        setVerified(undefined);
        setCheck(undefined);
        setNotice(action === 'undo' ? '已撤销本次注册，保留共享用户变量。' : report.action === 'initialize'
          ? '已创建配置目录，请核对连接预览后再确认注册。' : creating
          ? '已保存。请完全退出并重启 Codex 或新开终端，再验证回连。' : '配置已保存，请在新对话中验证回连。');
      }
    } catch {
      if (action === 'apply' || action === 'undo') {
        reload();
        setNotice('配置有变化或部分操作未完成，正在重新检测。请核对剩余步骤。');
      } else if (action === 'verify') {
        setTask('check');
        setNotice('未能打开 Codex。请检查桌面应用，或复制检查指令到 Codex。');
      } else setNotice('操作未完成。请核对当前工程和服务，或手动复制预览文字。');
    } finally { opening.current = false; setBusy(false); }
  }

  return <section style={panel} aria-label="Codex">
    <div style={row}>
      <strong style={{ fontSize: 14 }}>Codex</strong>
      <span>{t(dev ? '开发版' : '安装版')} · {alias}</span>
      <button type="button" style={{ marginLeft: 'auto' }} disabled={busy} onClick={reload}>{t('重新检测')}</button>
    </div>
    <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0,1fr)', columnGap: 14, rowGap: 4 }}>
      <span>{t('本机服务')}</span>
      <span>{!probe ? t('正在检测…') : probe.ready ? t('自检通过') + ' · ' + probe.toolCount + ' ' + t('个工具')
        : t(probe.error === 'busy' ? '连接数已满，稍后重新检测。' : probe.error === 'auth' ? '令牌无效，请核对实例与凭据。' : probe.error === 'session' ? '连接失效，请重新连接。' : '自检失败，请检查本机服务和端口。')}</span>
      <span>{t('桌面唤起')}</span><span>{t(handler === undefined ? '未确认' : handler ? '已注册' : '未找到，请使用复制指令')}</span>
      <span>CLI</span><span>{report ? report.version ?? t(report.cli ? '版本未知' : '未找到，可手动配置') : t(inspecting ? '正在检测…' : '检测失败')}</span>
      <span>{t('用户配置')}</span><span>{t(states[report?.global ?? 'unknown'])}{report?.customHome && ' · CODEX_HOME'}</span>
      <span>{t('工作区配置')}</span><span>{workspace ? t(states[report?.workspace ?? 'unknown']) : t('未选择，不推断当前对话配置')}</span>
      <span>{t('外部回连')}</span><span>{proof ? t(proof.codex ? '已收到 Codex 验证调用' : '已收到其他客户端验证调用') + ' · ' + new Date(proof.at).toLocaleTimeString()
        : t(check ? '等待客户端发送检查指令（3 分钟内）' : '待验证')}</span>
      {projectId && <><span>{t('当前工程')}</span><span style={{ overflowWrap: 'anywhere' }}>{projectName} · {t(bridge?.notice ?? (!here || !probe?.online ? '等待本窗口连接' : probe.manualReviewAvailable ? '已打开，可人工审核' : '已打开，审核工具未就绪'))}</span></>}
    </div>
    {bridge?.takeOver && <button type="button" disabled={busy} onClick={bridge.takeOver}>{t('在本窗口接管审核')}</button>}
    {!!blocked.length && <div role="status" style={{ overflowWrap: 'anywhere' }}>
      {t('Codex 的工具限制会影响连接或审核，请核对以下权限。')} {blocked.join(' · ')}
    </div>}
    {report?.workspaceHeaderHelper && workspace && report.workspace === 'matching' &&
      <div role="status">{t('此工作区按需获取开发版凭据，无需设置全局变量。')}</div>}
    {report && !report.workspaceHeaderHelper && workspace && report.workspace === 'matching' && report.variable !== report.globalVariable &&
      <div role="status">{t('工作区使用独立的凭据设置，请核对此工作区的生效变量。')}</div>}
    {report && (report.global === 'different' || report.global === 'disabled' || report.workspace === 'different' || report.workspace === 'disabled' || report.userCredential === 'different') &&
      <div role="status" style={{ color: theme.textMuted }}>{t('请在 Codex 设置中核对同名条目、启用状态、地址和凭据。不会自动覆盖现有配置。')}</div>}
    {missing && dev && !inspecting && <div style={row}>
      <span>{t('未检测到 agentediting-dev。请选择已配置开发版连接的可信工作目录，或按下方说明手动接入。')}</span>
      {desktop?.chooseCodexWorkspace && <button type="button" disabled={busy} onClick={() => void perform('choose')}>{t('选择工作目录')}</button>}
    </div>}
    {launchIssue && !inspecting && !(missing && dev) && <div style={{ color: theme.textMuted }}>{t(launchIssue)}</div>}
    {report && <details>
      <summary style={{ cursor: 'pointer' }}>{t('配置诊断与手动接入')}</summary>
      <div style={{ overflowWrap: 'anywhere', marginTop: 8 }}>
        {t('用户配置变量')} · {report.globalVariable ?? t('未确认')}<br />
        {workspace && !report.workspaceHeaderHelper && <>{t('工作区生效变量')} · {report.variable ?? t('未确认')}<br /></>}
        {t('当前应用进程')} · {t(states[report.processCredential])}　{t('Windows 用户')} · {t(states[report.userCredential])}
        <p>{t('选择可信的 Codex 工作目录可检查项目覆盖，启动对话时也将使用此目录。不要选择媒体库。')}</p>
        {workspace && <div>{workspace}</div>}
        {desktop?.chooseCodexWorkspace && !(missing && dev) && <button type="button" disabled={busy} onClick={() => void perform('choose')}>{t('选择工作目录')}</button>}
        {workspace && <button type="button" disabled={busy} onClick={() => { setWorkspace(undefined); reload(); }}>{t('取消选择')}</button>}
        {!report.workspaceHeaderHelper && <>
        <p>{t('没有 CLI 时可在客户端的 MCP 设置里添加 HTTP 服务。以下仅供核对，请勿重复添加同名条目或覆盖其他设置。')}</p>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{`[mcp_servers.${alias}]\nurl = "${endpoint}"\nbearer_token_env_var = "${variable}"`}</pre>
        {t(dev ? '仅在受信任的项目本地配置，凭据仅传给当前客户端进程，不改全局变量。' : '已配置但未验证时，请检查项目覆盖和客户端是否继承了正确的凭据。')}
        </>}
      </div>
    </details>}
    {report && report.action !== 'none' && <details>
      <summary style={{ cursor: 'pointer' }}>{t('查看待写入的变更')}</summary>
      <p style={{ overflowWrap: 'anywhere' }}>{report.customHome ? report.configHome : '~/.codex'} · {report.action === 'initialize'
        ? t('仅创建配置目录，不写入连接或凭据。')
        : <>{report.action === 'register' ? t('新增 openchatcut') : t('仅补充凭据')} · {endpoint}
          <br />{report.userCredential === 'missing' ? t('新增 Windows 用户环境变量') : t('沿用现有环境变量')} {installedMcpVariable}</>}</p>
      <button type="button" disabled={busy} onClick={() => void perform('apply')}>{t(report.action === 'initialize' ? '确认创建目录' : '确认写入')}</button>
    </details>}
    {report?.canUndo && <details><summary>{t('撤销选项')}</summary>
      <p>{t('只移除本次新增的用户级连接，保留其他工作区可能使用的 Windows 用户变量。')}</p>
      <button type="button" disabled={busy} onClick={() => void perform('undo')}>{t('撤销本次注册')}</button>
    </details>}
    <div style={row}>
      {(Object.keys(tasks) as HandoffTask[]).filter(key => projectId || key === 'check').map(key =>
        <button key={key} type="button" aria-pressed={task === key} style={task === key ? primary : undefined} disabled={busy}
          onClick={() => { setTask(key); setNotice(''); }}>{t(tasks[key])}</button>)}
    </div>
    {offerCheck && !checkOnly && text && <strong>{t('验证后交接的工程指令')}</strong>}
    {text && <div style={{ background: theme.inset, borderRadius: 6, padding: 10, overflowWrap: 'anywhere', userSelect: 'text' }}>{text}</div>}
    {(checkOnly || text) && <>
      <div style={row}>
        {offerCheck ? <button type="button" style={primary} disabled={busy} onClick={() => void perform('verify')}>{t('打开 Codex 检查连接')}</button>
          : desktopAvailable && !checkOnly && <button type="button" style={editDisabled ? undefined : primary} disabled={editDisabled} onClick={() => void perform('launch')}>{t('在 Codex 中继续')}</button>}
        {checkOnly && !check && <button type="button" disabled={busy || inspecting || !probe} onClick={() => void perform('begin')}>{t('生成一次性检查指令')}</button>}
        {text && <button type="button" disabled={busy || !canAct} onClick={() => void perform('copy')}>
          {t(proof?.codex && launchIssue && !checkOnly ? '复制交接指令' : '复制给其他 Agent')}
        </button>}
      </div>
    </>}
    <div role="status" style={{ color: theme.textMuted }}>{notice ? t(notice) : offerCheck
      ? t('打开 Codex 只会预填检查指令，不带工程信息。请自行发送，验证后再交接工程。')
      : t('仅预填指令，不会自动发送或创建草案。')}</div>
  </section>;
}
