import type { WebContents, WebContentsDidStartNavigationEventParams } from 'electron';

// Editor routes use the hash. Closing the export panel leaves it unchanged,
// but returning home or changing projects unmounts the owner and its job store.
const editorId = (url: string) => /#\/editor\/(.+)$/.exec(url)?.[1];

export function watchResolveOwner(sender: WebContents, controller: AbortController, expectedProject?: string) {
  const stop = () => controller.abort();
  const owner = sender.isDestroyed() ? undefined : editorId(sender.getURL());
  const navigate = ({ url, isSameDocument, isMainFrame }: WebContentsDidStartNavigationEventParams) => {
    if (isMainFrame && (!isSameDocument || editorId(url) !== owner)) stop();
  };
  sender.once('destroyed', stop);
  sender.once('render-process-gone', stop);
  sender.on('did-start-navigation', navigate);
  // A picker or media preflight may have completed after the project changed.
  if (sender.isDestroyed() || (expectedProject !== undefined && owner !== expectedProject)) stop();
  return () => {
    sender.off('destroyed', stop);
    sender.off('render-process-gone', stop);
    sender.off('did-start-navigation', navigate);
  };
}
