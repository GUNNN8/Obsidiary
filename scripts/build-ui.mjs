import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const clientDir = path.join(rootDir, 'src', 'ui', 'client');
const outFile = path.join(rootDir, 'dist', 'ui', 'dashboard.html');

async function buildUi() {
  const cssPath = path.join(clientDir, 'styles.css');
  const entryPath = path.join(clientDir, 'app.ts');

  const css = fs.readFileSync(cssPath, 'utf8');
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022', 'chrome120'],
    minify: true,
    write: false,
    logLevel: 'silent',
  });

  const jsFile = result.outputFiles?.[0];
  if (!jsFile) {
    throw new Error('esbuild produced no output for src/ui/client/app.ts');
  }
  // Prevent accidental closing tag inside inlined script/style
  const safeJs = jsFile.text.replace(/<\/script/gi, '<\\/script');
  const safeCss = css.replace(/<\/style/gi, '<\\/style');

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Obsidiary Control Plane</title>
  <script>
    try {
      var saved = window.parent === window ? localStorage.getItem('obsidiary-color-scheme') : null;
      if (saved === 'light' || saved === 'dark') {
        var meta = document.querySelector('meta[name="color-scheme"]');
        if (meta) meta.setAttribute('content', saved);
      }
    } catch (_) {}
  </script>
  <style>${safeCss}</style>
</head>
<body>
  <div id="app" class="shell">
    <div class="boot-state">正在连接 Obsidiary 本地记忆引擎...</div>
  </div>

  <div role="region" aria-label="通知" class="toast-region">
    <div id="toast-box" class="toast-box" popover="manual">
      <span id="toast-text"></span>
      <button type="button" class="btn btn-sm" popovertarget="toast-box" popovertargetaction="hide">关闭</button>
    </div>
  </div>

  <div id="sr-announcer" aria-live="polite" class="visually-hidden"></div>

  <dialog id="confirm-dialog" closedby="any" aria-labelledby="confirm-title">
    <div class="dialog-head">
      <h1 id="confirm-title">确认操作</h1>
    </div>
    <div class="dialog-body" id="confirm-body"></div>
    <form method="dialog" class="dialog-foot">
      <button type="submit" id="confirm-cancel" value="cancel" class="btn" autofocus>取消</button>
      <button type="submit" id="confirm-ok" value="confirm" class="btn btn-primary">确认</button>
    </form>
  </dialog>

  <dialog id="preview-dialog" closedby="any" aria-labelledby="preview-title">
    <div class="dialog-head">
      <div>
        <h1 id="preview-title">笔记预览</h1>
        <div id="preview-sub" class="row-meta mono"></div>
      </div>
      <form method="dialog">
        <button type="submit" value="close" class="btn btn-sm">关闭</button>
      </form>
    </div>
    <div class="dialog-body">
      <pre id="preview-body" class="code-view"></pre>
    </div>
  </dialog>

  <dialog id="vault-manager-dialog" closedby="any" aria-labelledby="vault-mgr-title">
    <div class="dialog-head">
      <div>
        <h1 id="vault-mgr-title">工作区专属记忆库</h1>
        <div class="row-meta">每个工作区至多绑定 1 个物理隔离库，默认存于工作区外部目录、跟随全局策略并自动注册 Obsidian 列表。</div>
      </div>
      <form method="dialog">
        <button type="submit" value="close" class="btn btn-sm">关闭</button>
      </form>
    </div>
    <div class="dialog-body" id="vault-mgr-body"></div>
  </dialog>

  <script>${safeJs}</script>
</body>
</html>
`;

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, html, 'utf8');
  const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`Built single-file UI: ${path.relative(rootDir, outFile)} (${kb} KB)`);
}

buildUi().catch((err) => {
  console.error(err);
  process.exit(1);
});
