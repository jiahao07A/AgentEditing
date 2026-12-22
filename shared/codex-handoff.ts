export type HandoffTask = 'check' | 'inspect' | 'broll' | 'custom';
export interface CodexHandoff {
  task: HandoffTask;
  dev: boolean;
  instanceId?: string;
  projectId?: string;
  checkId?: string;
}

export function handoffText(request: CodexHandoff): string {
  const { dev, task, projectId, checkId } = request;
  if (typeof dev !== 'boolean') throw Error('Invalid instance');
  const service = dev ? 'agentediting-dev' : 'openchatcut';
  const start = `仅使用 ${service} 连接 AgentEditing ${dev ? '开发版' : '安装版'}。`;
  if (task === 'check') {
    if (typeof checkId !== 'string' || !/^[a-f0-9-]{36}$/.test(checkId)) throw Error('Invalid check');
    return start + `只调用 openchatcut_status({"checkId":"${checkId}"})，报告 checkAccepted 和实例类型。若找不到该服务，请告知我需要在当前工作区配置它并停止，不要改用其他服务。不要列工程或开始编辑。`;
  }
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(projectId)) throw Error('Invalid target');
  if (typeof request.instanceId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(request.instanceId)) {
    throw Error('Missing handoff instance');
  }
  const target = start + `工程 ID ${projectId}，expectedInstanceId=${request.instanceId}。调用 openchatcut_status、list_projects 和 target_project(requireBrowser=true) 时都传入这两个原值。核对返回的 instanceId、工程与 browser。若不匹配、不支持、未打开或已有草案，请停止并说明，勿改用其他实例。`;
  switch (task) {
    case 'inspect': return target + '只读了解工程和时间线。如需手动会话请先说明，不修改、不提交、不接管。核对本次新建会话仍在草拟且 operationCount=0 后，只释放这份空草案。';
    case 'broll': return target + '加载 voiceover-broll，按台词配画面，保留口播、原声与节奏，补充画面静音。用 manual 提交一份草案给我审核，收到 applied 才算应用。';
    case 'custom': return target + '仅按我补充的要求执行。未给具体任务时等待，修改默认先给我人工审核。';
    default: throw Error('Invalid task');
  }
}

export function codexHandoffUrl(request: CodexHandoff, hash: string, dev: boolean, workspace?: string): string {
  if (request.dev !== dev || (request.task !== 'check' && hash !== '#/editor/' + request.projectId)) {
    throw Error('Project changed');
  }
  const url = 'codex://new?prompt=' + encodeURIComponent(handoffText(request))
    + (workspace ? '&path=' + encodeURIComponent(workspace) : '');
  if (url.length > 2048) throw Error('Use clipboard');
  return url;
}
