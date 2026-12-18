import {
  useCallback, useEffect, useRef, useState, type RefObject,
} from 'react';
import type {
  CodexAgentModel, CodexAgentStatus, CodexLoginMode, CodexLoginStartResponse, CodexUsage,
} from '../../../shared/codex-agent';
import {
  cancelCodexLogin, fetchCodexModels, fetchCodexStatus, fetchCodexUsage, logoutCodex, startCodexLogin,
} from '../../agent/codex/client';
import { applyCodexAgentStatus } from '../../agent/model-selection';
import { t } from '../../i18n/locale';

const LOGIN_POLL_MS = 1_500;

interface RemoteStatusState {
  readonly status: CodexAgentStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
}

interface RemoteStatusControl {
  readonly state: RemoteStatusState;
  readonly refresh: (mode?: 'initial' | 'poll' | 'silent' | 'manual') => Promise<CodexAgentStatus | null>;
}

export interface CodexSettingsController {
  readonly usage: CodexUsage | null;
  readonly retryUsage: () => void;
  readonly status: CodexAgentStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly login: CodexLoginStartResponse | null;
  readonly loginBusy: boolean;
  readonly logoutBusy: boolean;
  readonly modelBusy: boolean;
  readonly modelError: string | null;
  readonly models: readonly CodexAgentModel[];
  readonly refresh: () => Promise<CodexAgentStatus | null>;
  readonly startLogin: (mode: CodexLoginMode) => Promise<void>;
  readonly cancelLogin: () => Promise<void>;
  readonly logout: () => Promise<void>;
  readonly discoverModels: () => Promise<readonly CodexAgentModel[]>;
}

export function safeHttpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function useMountedRef(): RefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

function useCodexStatusControl(): RemoteStatusControl {
  const mounted = useMountedRef();
  const generation = useRef(0);
  const [state, setState] = useState<RemoteStatusState>({ status: null, loading: true, error: null });
  const inFlight = useRef(false);
  const refresh = useCallback<RemoteStatusControl['refresh']>(async (mode = 'initial') => {
    if (mode === 'poll' && inFlight.current) return null;
    const syncLogin = mode === 'manual';
    inFlight.current = true;
    const request = ++generation.current;
    if (syncLogin || mode === 'initial') setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const status = await fetchCodexStatus(syncLogin);
      if (request !== generation.current) return null;
      if (mounted.current) setState({ status, loading: false, error: null });
      return status;
    } catch (error) {
      if (mounted.current && request === generation.current) {
        setState((current) => ({
          ...current, loading: false, error: syncLogin && error instanceof Error
            ? error.message : t('无法连接 Codex 服务，请确认开发服务正在运行。'),
        }));
      }
      return null;
    } finally {
      if (request === generation.current) inFlight.current = false;
    }
  }, [mounted]);
  useEffect(() => { void refresh(); }, [refresh]);
  return { state, refresh };
}

function usePendingLogin(remote: RemoteStatusControl) {
  const refresh = remote.refresh;
  const mounted = useMountedRef();
  const [login, setLogin] = useState<CodexLoginStartResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startLogin = useCallback(async (mode: CodexLoginMode): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const started = await startCodexLogin(mode);
      if (!mounted.current) return;
      setLogin(started);
      if (started.type === 'chatgpt') {
        const authUrl = safeHttpsUrl(started.authUrl);
        if (authUrl) window.open(authUrl, '_blank', 'noopener,noreferrer');
      }
    } catch {
      if (mounted.current) setError(t('无法启动登录，请稍后重试。'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [mounted]);
  const cancelLogin = useCallback(async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await cancelCodexLogin(login?.loginId);
      if (mounted.current) setLogin(null);
      await refresh('silent');
    } catch {
      if (mounted.current) setError(t('无法取消登录，请稍后重试。'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [login, mounted, refresh]);
  useEffect(() => {
    if (!login && !remote.state.status?.loginPending) return;
    let stopped = false;
    const poll = async () => {
      const status = await refresh('poll');
      if (stopped || !mounted.current) return;
      if (status && !status.loginPending) setLogin(null);
      else timer = window.setTimeout(poll, LOGIN_POLL_MS);
    };
    let timer = window.setTimeout(poll, LOGIN_POLL_MS);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [login, mounted, refresh, remote.state.status?.loginPending]);
  useEffect(() => setError(null), [remote.state.status]);
  return { login, busy, error, startLogin, cancelLogin };
}

function useCodexLogout(remote: RemoteStatusControl, onLoggedOut: () => void) {
  const refresh = remote.refresh;
  const mounted = useMountedRef();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const logout = useCallback(async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await logoutCodex();
      onLoggedOut();
      await refresh('silent');
    } catch {
      if (mounted.current) setError(t('无法退出登录，请稍后重试。'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [mounted, onLoggedOut, refresh]);
  useEffect(() => setError(null), [remote.state.status]);
  return { busy, error, logout };
}

function useCodexModels(autoDiscover: boolean) {
  const mounted = useMountedRef();
  const autoStarted = useRef(false);
  const requestGeneration = useRef(0);
  const [models, setModels] = useState<readonly CodexAgentModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reset = useCallback((): void => {
    requestGeneration.current += 1;
    autoStarted.current = false;
    if (!mounted.current) return;
    setModels([]);
    setBusy(false);
    setError(null);
  }, [mounted]);
  const discoverModels = useCallback(async (): Promise<readonly CodexAgentModel[]> => {
    const generation = ++requestGeneration.current;
    setBusy(true); setError(null);
    try {
      const response = await fetchCodexModels();
      if (generation !== requestGeneration.current) return [];
      if (response.error) {
        if (mounted.current) setError(t('读取模型失败：{message}', { message: response.error }));
        return [];
      }
      if (mounted.current) setModels(response.models);
      return response.models;
    } catch {
      if (generation === requestGeneration.current && mounted.current) {
        setError(t('无法读取 Codex 模型，请稍后重试。'));
      }
      return [];
    } finally {
      if (generation === requestGeneration.current && mounted.current) setBusy(false);
    }
  }, [mounted]);
  useEffect(() => {
    if (!autoDiscover) {
      reset();
      return;
    }
    if (autoStarted.current) return;
    autoStarted.current = true;
    void discoverModels();
  }, [autoDiscover, discoverModels, reset]);
  return { models, busy, error, discoverModels, reset };
}

function useCodexUsage(status: CodexAgentStatus | null) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ status: CodexAgentStatus; attempt: number; usage: CodexUsage }>();
  useEffect(() => {
    if (!status?.usageSession) return;
    const controller = new AbortController();
    void fetchCodexUsage(status.usageSession, controller.signal)
      .catch((): CodexUsage => ({ state: 'failed' }))
      .then(usage => {
        if (!controller.signal.aborted) setResult({ status, attempt, usage });
      });
    return () => controller.abort();
  }, [status, attempt]);
  return {
    usage: result && result.status === status && result.attempt === attempt ? result.usage : null,
    retryUsage: () => retry(value => value + 1),
  };
}

export function useCodexSettings(savedModel?: string, savedReasoningEffort?: string): CodexSettingsController {
  const remote = useCodexStatusControl();
  const login = usePendingLogin(remote);
  const models = useCodexModels(remote.state.status?.account?.type === 'chatgpt');
  useEffect(() => {
    if (remote.state.status) {
      applyCodexAgentStatus(
        remote.state.status,
        savedModel,
        savedReasoningEffort,
        models.models,
      );
    }
  }, [models.models, remote.state.status, savedModel, savedReasoningEffort]);
  const logout = useCodexLogout(remote, models.reset);
  const usage = useCodexUsage(remote.state.loading || remote.state.error || logout.busy ||
    remote.state.status?.loginPending ? null : remote.state.status);
  return {
    ...usage,
    status: remote.state.status,
    loading: remote.state.loading,
    error: login.error ?? logout.error ?? remote.state.error,
    login: login.login,
    loginBusy: login.busy,
    logoutBusy: logout.busy,
    modelBusy: models.busy,
    modelError: models.error,
    models: models.models,
    refresh: async () => {
      const status = await remote.refresh('manual');
      if (status?.account?.type === 'chatgpt' && remote.state.status?.account?.type === 'chatgpt') {
        models.reset();
        await models.discoverModels();
      }
      return status;
    },
    startLogin: login.startLogin,
    cancelLogin: login.cancelLogin,
    logout: logout.logout,
    discoverModels: models.discoverModels,
  };
}
