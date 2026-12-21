import type { AgentContext } from '../context';

// Once a run enters the four-tool workflow it cannot fall back to unrestricted edits,
// including after revocation. A new run has a distinct host-generated identity.
const owners = new Set<string>();
const revoked = new Set<string>();
export function revokeOwner(id: string) {
  revoked.add(id);
}
export function revokedOwner(id: string) {
  return revoked.has(id);
}
export const brollTools = ['search_media', 'view_asset_frames', 'edit_item', 'view_timeline_frames'];
/** Routing only. Permissions always come from the editor, never from prompt text. */
export function isBrollRequest(text: string) {
  return (
    /配片|配画面|补画面|补空缺|b[- ]?roll|只换.{0,12}(镜头|远景|近景)|只换\s*[A-Z]\b|(?:共享媒体夹|共享夹).{0,30}(试剪|剪辑|配上|覆盖|替换)|自动剪辑.{0,30}共享媒体夹/iu.test(
      text,
    ) &&
    !/怎么|如何|介绍一下|为什么|教程|仅建议|只问|不要配片|不需要配片|撤回|撤销|回撤|重做|\bundo\b|\bredo\b/iu.test(text)
  );
}
export function isBrollRoster(names: readonly string[]) {
  return names.length === brollTools.length && brollTools.every((name) => names.includes(name));
}
export function bindBroll(owner: string) {
  owners.add(owner);
}
export function inBrollSession(id: string) {
  return owners.has(id);
}
export function activeBrollOwner(ctx: AgentContext) {
  return inBrollSession(ctx.brollOwner?.id ?? '');
}
