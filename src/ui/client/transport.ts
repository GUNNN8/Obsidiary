import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

export type TransportMode = 'mcp-app' | 'web-http';

export interface ControlPlaneTransport {
  readonly mode: TransportMode;
  connect(): Promise<void>;
  call<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T>;
  onInitialState(cb: (state: unknown) => void): void;
  canOpenLink(): boolean;
  openLink(url: string): Promise<boolean>;
}

function getCsrfToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="obsidiary-csrf"]');
  return meta?.content?.trim() ?? '';
}

function getMcpAppToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="obsidiary-app-token"]');
  return meta?.content?.trim() ?? '';
}

function extractMcpToolPayload(result: {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}): unknown {
  if (result.isError) {
    const errText =
      result.content?.find((c) => c.type === 'text' && c.text)?.text ?? 'Control plane action failed';
    throw new Error(errText);
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const textBlock = result.content?.find((c) => c.type === 'text' && c.text)?.text;
  if (!textBlock) return {};
  try {
    return JSON.parse(textBlock);
  } catch {
    return { raw: textBlock };
  }
}

export function createControlPlaneTransport(): ControlPlaneTransport {
  const isIframe = (() => {
    try {
      return window.parent !== window;
    } catch {
      return true;
    }
  })();

  const hasWebCsrf = Boolean(getCsrfToken());
  const mode: TransportMode = isIframe && !hasWebCsrf ? 'mcp-app' : 'web-http';

  if (mode === 'mcp-app') {
    const app = new App(
      { name: 'Obsidiary Control Plane', version: '0.1.0' },
      { availableDisplayModes: ['inline', 'fullscreen'] },
    );
    let initialStateCb: ((state: unknown) => void) | undefined;
    let bufferedInitialState: unknown;
    let hasBufferedInitial = false;

    const applyHostCtx = (
      ctx: ReturnType<App['getHostContext']> | undefined,
    ): void => {
      const caps = app.getHostCapabilities();
      const hostName = (app.getHostVersion()?.name ?? '').toLowerCase();
      const isClaudeHost = hostName.includes('claude');
      const isInlineMode = ctx?.displayMode === 'inline';
      const isGlobalView = !caps?.message && !caps?.updateModelContext;
      const reportedTop =
        typeof ctx?.safeAreaInsets?.top === 'number' && Number.isFinite(ctx.safeAreaInsets.top)
          ? Math.max(0, Math.round(ctx.safeAreaInsets.top))
          : 0;
      // Antigravity's full-page `global` MCP App view overlays a ~40px translucent titlebar/drag bar at y=0.
      // Honor host-reported safeAreaInsets.top when present; apply the 44px fallback only to non-Claude non-inline global views.
      const topInsetPx =
        reportedTop > 0
          ? reportedTop
          : isGlobalView && !isClaudeHost && !isInlineMode
            ? 44
            : 0;
      document.documentElement.style.setProperty('--host-top-inset', `${topInsetPx}px`);
      document.documentElement.dataset.mcpSurface = isGlobalView ? 'global' : 'pane';
      if (ctx?.displayMode) {
        document.documentElement.dataset.mcpDisplayMode = ctx.displayMode;
      }

      if (!ctx) return;
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
        if (meta && (ctx.theme === 'light' || ctx.theme === 'dark')) {
          meta.setAttribute('content', ctx.theme);
        }
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };

    // Register handlers BEFORE connect() per MCP Apps lifecycle rules
    app.ontoolresult = (result) => {
      try {
        const data = extractMcpToolPayload(result as Parameters<typeof extractMcpToolPayload>[0]);
        if (initialStateCb) {
          initialStateCb(data);
        } else {
          bufferedInitialState = data;
          hasBufferedInitial = true;
        }
      } catch {
        // fallback fetch will load full state
      }
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostCtx(ctx);
    };

    return {
      mode: 'mcp-app',
      async connect() {
        await app.connect();
        applyHostCtx(app.getHostContext());
      },
      async call<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T> {
        const res = await app.callServerTool({
          name: 'obsidiary_app_action',
          arguments: { action, params: params ?? {}, appToken: getMcpAppToken() },
        });
        return extractMcpToolPayload(
          res as Parameters<typeof extractMcpToolPayload>[0],
        ) as T;
      },
      onInitialState(cb) {
        initialStateCb = cb;
        if (hasBufferedInitial) {
          hasBufferedInitial = false;
          cb(bufferedInitialState);
        }
      },
      canOpenLink() {
        return Boolean(app.getHostCapabilities()?.openLinks);
      },
      async openLink(url: string) {
        if (!app.getHostCapabilities()?.openLinks) return false;
        const res = await app.openLink({ url });
        return !res?.isError;
      },
    };
  }

  // Standalone or DSH-embedded Web UI transport (relative POST api/action with CSRF token)
  return {
    mode: 'web-http',
    async connect() {
      // Nothing to handshake over local HTTP
    },
    async call<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T> {
      const token = getCsrfToken();
      const actionUrl = new URL('api/action', window.location.href).toString();
      const response = await fetch(actionUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Obsidiary-Token': token,
        },
        body: JSON.stringify({ action, params: params ?? {} }),
      });
      const json = (await response.json().catch(() => null)) as
        | { ok?: boolean; data?: T; error?: string }
        | null;
      if (!response.ok || !json?.ok) {
        throw new Error(json?.error || `HTTP ${response.status}`);
      }
      return json.data as T;
    },
    onInitialState() {
      // Standalone web fetches get_dashboard_state on boot
    },
    canOpenLink() {
      return true;
    },
    async openLink(url: string) {
      return Boolean(window.open(url, '_blank', 'noopener'));
    },
  };
}
