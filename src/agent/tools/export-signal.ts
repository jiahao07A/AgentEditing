import type { AgentContext } from '../context';

export function agentExportSignal(ctx: AgentContext): AbortSignal {
  const lifetime = ctx.externalRun ? ctx.externalRun.lifetimeSignal : ctx.brollOwner?.signal;
  const signals = [lifetime, ctx.externalRun?.signal].filter((value): value is AbortSignal => !!value);
  return AbortSignal.any(signals);
}
