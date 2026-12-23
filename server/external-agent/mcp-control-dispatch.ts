import type { McpSession } from './mcp.ts';
import { ExternalEditorCallError } from './broker.ts';
import { bindingMode, boundProjectId, projectForRead, requestedProjectId, requireExplicitTarget, targetMcpProject } from './mcp-binding.ts';
import { acceptMcpCheck, mcpInstanceId } from './mcp-checks.ts';
import { editorLinks, projectPage } from './mcp-projects.ts';
import { createExternalProject, listExternalProjects } from './projects.ts';
import { mcpStatus, mcpTools } from './mcp-tool-catalog.ts';
import { sendMcpToolListChangedIfChanged } from './mcp-tool-exposure.ts';

export async function callControlTool(
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
  baseUrl: string,
): Promise<unknown | undefined> {
  // Record the user's new selection before any early rejection, including a
  // missing instance ID while a previous conflict is being resolved.
  const wrongInstance = args.expectedInstanceId !== undefined && args.expectedInstanceId !== mcpInstanceId;
  if (name === 'target_project' || wrongInstance) requireExplicitTarget(session);
  if (wrongInstance) {
    session.instanceConflict = true;
    throw new ExternalEditorCallError('rejected',
      'This handoff belongs to another instance. Return to the selected editor and regenerate the handoff.', 'INSTANCE_MISMATCH');
  }
  if (session.instanceConflict && name !== 'openchatcut_status'
    && !(name === 'target_project' && args.expectedInstanceId === mcpInstanceId)) {
    throw new ExternalEditorCallError('rejected', 'Recheck the instance before selecting a project.', 'INSTANCE_MISMATCH');
  }
  if (name === 'openchatcut_status') {
    const status = mcpStatus(session, requestedProjectId(args.projectId));
    if (args.checkId === undefined) return status;
    return {
      instance: status.instance, instanceId: mcpInstanceId, toolCount: status.toolCount,
      catalogChangedSinceList: status.catalogChangedSinceList,
      checkAccepted: !session.diagnostic && !session.builtinApprovalMode
        && acceptMcpCheck(args.checkId, Date.now(), session.server?.getClientVersion()?.name),
    };
  }
  if (name === 'list_projects') {
    const projects = await listExternalProjects(args.includeDeleted === true);
    return projectPage(projects, args, baseUrl);
  }
  if (name === 'create_project') {
    if (session.needsExplicitTarget || session.targeting) {
      throw new ExternalEditorCallError('rejected', 'Resolve the previous target before creating a project.', 'TARGET_REQUIRED');
    }
    if (boundProjectId(session)) {
      throw new ExternalEditorCallError(
        'rejected',
        'A project-bound MCP session cannot create or switch to another project. Start a new MCP session.', 'PROJECT_MISMATCH',
      );
    }
    const editorUrl = editorLinks(baseUrl);
    const project = await createExternalProject(args);
    return { ...project, editorUrl: editorUrl(project.id) };
  }
  if (name === 'target_project') {
    const projectId = requestedProjectId(args.projectId);
    if (!projectId) throw new ExternalEditorCallError('rejected', 'projectId is required');
    const url = editorLinks(baseUrl)(projectId);
    if (args.requireBrowser !== undefined && typeof args.requireBrowser !== 'boolean') {
      throw new ExternalEditorCallError('rejected', 'requireBrowser must be a boolean', 'INVALID_ARGUMENT');
    }
    // A handoff never creates an offline lease. Explicitly reaffirming the
    // existing offline project is the only way back to its draft after a mix-up.
    const reaffirmOffline = args.requireBrowser === false && session.offline?.binding().projectId === projectId;
    const requireBrowser = args.requireBrowser === true || (args.expectedInstanceId !== undefined && !reaffirmOffline);
    const binding = await targetMcpProject(session, projectId, url, requireBrowser);
    await sendMcpToolListChangedIfChanged(session, mcpTools(session));
    return { ok: true, instanceId: mcpInstanceId, bindingMode: bindingMode(session), binding, editorUrl: url };
  }
  if (name === 'get_editor_url') {
    const projectId = projectForRead(session, args.projectId);
    return { projectId, editorUrl: editorLinks(baseUrl)(projectId) };
  }
  return undefined;
}
