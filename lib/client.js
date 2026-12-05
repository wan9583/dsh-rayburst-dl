/**
 * dsh-rayburst-dl — client 半边
 *
 * 左侧栏一个「下载」条目 → 点开是下载面板。
 * 数据全部走 host 的 /api/raydl.* 通道，本文件不碰 aria2。
 */

window.__ModuleLoader__.load({
  id: 'dsh-rayburst-dl',
  factory: (require) => {
    const React = require('react');
    const { useState, useEffect, useRef, useCallback, useMemo } = React;
    const h = React.createElement;

    const PLUGIN_ID = 'dsh-rayburst-dl';
    const API_PATH = '/api';
    /** 自己申请的通道：/api 已被别的插件占用（每通道只能一个 interceptor）。 */
    const API_CHANNEL = '/raydl';
    const POLL_MS = 1500;

    /* ------------------------------------------------------------ 工具函数 */

    function formatBytes(value) {
      const n = Number(value || 0);
      if (!Number.isFinite(n) || n <= 0) return '—';
      if (n < 1024) return `${n} B`;
      if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
      if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
      return `${(n / 1024 ** 3).toFixed(2)} GB`;
    }

    function formatSpeed(value) {
      const n = Number(value || 0);
      if (!Number.isFinite(n) || n <= 0) return '';
      return `${formatBytes(n)}/s`;
    }

    /* --------------------------- 链接识别（照官方 rayburst-connect 的规则） */

    const DOCUMENT_EXTENSIONS = /\.(?:html?|xhtml|mhtml?|xml|php|asp|aspx|jsp)$/i;
    const DEDUPE_WINDOW_MS = 5000;

    function stripControlCharacters(value) {
      return Array.from(String(value || ''))
        .filter((ch) => {
          const code = ch.charCodeAt(0);
          return code > 31 && code !== 127 && (code < 128 || code > 159);
        })
        .join('');
    }

    function normalizeFilename(filename) {
      const basename = String(filename || '').trim().replace(/^.*[/\\]/, '');
      return stripControlCharacters(basename)
        .replace(/[<>:"|?*\x00-\x1f]/g, '_')
        .replace(/[. ]+$/, '')
        .trim();
    }

    /** 云盘预签名 URL 把真名放在 content-disposition 查询参数里。 */
    function parseContentDispositionFilename(header) {
      const value = String(header || '');
      if (!value) return '';
      const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
      if (star) {
        try {
          return normalizeFilename(decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')));
        } catch {
          /* 坏值就当没有 */
        }
      }
      const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
      if (plain) return normalizeFilename((plain[2] ?? plain[1] ?? '').trim().replace(/^"|"$/g, ''));
      return '';
    }

    function extractFilenameFromUrl(url) {
      try {
        const parsed = new URL(url);
        const cd =
          parsed.searchParams.get('response-content-disposition') ||
          parsed.searchParams.get('content-disposition');
        if (cd) {
          const fromHeader = parseContentDispositionFilename(cd);
          if (fromHeader) return fromHeader;
        }
        const fromQuery = parsed.searchParams.get('filename');
        if (fromQuery) return normalizeFilename(fromQuery);
        const decoded = decodeURIComponent(parsed.pathname);
        const basename = decoded.split('/').pop() || '';
        if (!basename || !basename.includes('.')) return '';
        return normalizeFilename(basename);
      } catch {
        return '';
      }
    }

    function resolveFileExtension(names) {
      for (const name of names) {
        if (!name) continue;
        const basename = String(name).trim().replace(/^.*[/\\]/, '').toLowerCase();
        if (!basename || basename === 'download') continue;
        const dot = basename.indexOf('.');
        if (dot <= 0 || dot === basename.length - 1) continue;
        return basename.slice(dot + 1);
      }
      return '';
    }

    function matchesExtension(extension, configured) {
      return extension === configured || extension.endsWith(`.${configured}`);
    }

    function parseExtensionList(text) {
      const seen = new Set();
      const out = [];
      for (const token of String(text || '').split(/[,\s]+/)) {
        const ext = token.trim().toLowerCase().replace(/^\.+/, '');
        if (!ext || !/^[a-z0-9]+(?:\.[a-z0-9]+)*$/.test(ext) || seen.has(ext)) continue;
        seen.add(ext);
        out.push(ext);
      }
      return out;
    }

    /** 命中返回 { filename, extension }，否则 null（交给浏览器）。 */
    function inspectDownloadLink(url, extensions) {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return null;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      const filename = extractFilenameFromUrl(url);
      if (DOCUMENT_EXTENSIONS.test(parsed.pathname) || DOCUMENT_EXTENSIONS.test(filename)) return null;
      const extension = resolveFileExtension([filename, parsed.pathname]);
      if (!extension) return null;
      if (extensions.length && !extensions.some((item) => matchesExtension(extension, item))) return null;
      return { filename, extension };
    }

    /* ------------------------------ 点击拦截（常驻，挂在 shell.overlay 上） */

    function ClickInterceptor({ call }) {
      useEffect(() => {
        if (typeof call !== 'function') return undefined;

        let extensions = parseExtensionList('');
        let enabled = true;
        let disposed = false;

        const recent = new Map();
        const onClick = (event) => {
          if (!enabled || disposed) return;
          if (event.defaultPrevented || event.button !== 0) return;
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
          if (!target) return;
          const url = target.href;
          if (!url) return;
          const hit = inspectDownloadLink(url, extensions);
          if (!hit) return;

          const now = Date.now();
          for (const [key, at] of recent) if (now - at > DEDUPE_WINDOW_MS) recent.delete(key);
          event.preventDefault();
          event.stopPropagation();
          if (recent.has(url)) return;
          recent.set(url, now);
          const payload = { url };
          if (hit.filename) payload.out = hit.filename;
          Promise.resolve(call('add', payload)).catch(() => undefined);
        };

        document.addEventListener('click', onClick, true);

        Promise.resolve(call('state', {}))
          .then((value) => {
            if (disposed || !value) return;
            if (value.config && value.config.clickIntercept === false) enabled = false;
            if (value.config) extensions = parseExtensionList(value.config.extensions);
          })
          .catch(() => undefined);

        return () => {
          disposed = true;
          document.removeEventListener('click', onClick, true);
        };
      }, [call]);

      return null;
    }

    /** 常驻桥：插件 ctx 在 apply 时才拿到，所以包一层。 */
    function InterceptorBridge() {
      const ctx = usePluginContext();
      const call = useRpc(ctx);
      return h(ClickInterceptor, { call });
    }

    const STATUS_LABEL = {
      active: '下载中',
      waiting: '排队中',
      paused: '已暂停',
      complete: '已完成',
      error: '失败',
      removed: '已移除',
      unknown: '未知',
    };

    function percentOf(task) {
      if (!task || !task.total) return task?.status === 'complete' ? 100 : 0;
      return Math.max(0, Math.min(100, Math.floor((task.bytes / task.total) * 100)));
    }

    function shortError(task) {
      if (!task?.error) return '';
      return task.error.length > 120 ? `${task.error.slice(0, 120)}…` : task.error;
    }

    /* --------------------------------------------------------------- 样式 */

    const STYLE_ID = 'dsh-raydl-style';

    const CSS = `
.rdl{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary,#18202c);font:14px/1.6 var(--dsh-font-family-content,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);container-type:inline-size;container-name:raydl}
.rdl *{box-sizing:border-box}
.rdl-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:20px 28px 14px;border-bottom:1px solid var(--dsw-alias-border-l3,#e7e9ef);flex-shrink:0}
.rdl-title{font-size:18px;font-weight:650;letter-spacing:-.01em;margin:0}
.rdl-badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:2px 9px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f4f5f8);color:var(--dsw-alias-label-secondary,#667085)}
.rdl-dot{width:7px;height:7px;border-radius:50%;background:#9aa4b2;flex-shrink:0}
.rdl-dot[data-on=true]{background:#22a06b}
.rdl-dot[data-on=false]{background:#c9483c}
.rdl-spacer{flex:1}
.rdl-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:6px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,#e0e3ea);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap;transition:background .12s}
.rdl-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,#f4f5f8)}
.rdl-btn:disabled{opacity:.45;cursor:not-allowed}
.rdl-btn-ghost{border-color:transparent;background:transparent}
.rdl-btn-danger{color:#b43c3c}
.rdl-btn-sm{min-height:28px;padding:3px 9px;font-size:12px}
.rdl-body{flex:1;min-height:0;overflow:auto;padding:0 28px 28px}
.rdl-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;padding:64px 24px;color:var(--dsw-alias-label-secondary,#667085)}
.rdl-empty strong{color:var(--dsw-alias-label-primary,#18202c);font-size:15px;font-weight:600}
.rdl-list{display:flex;flex-direction:column}
.rdl-item{display:flex;flex-direction:column;gap:8px;padding:16px 0;border-bottom:1px solid var(--dsw-alias-border-l3,#edeff4)}
.rdl-item:last-child{border-bottom:0}
.rdl-item-top{display:flex;align-items:flex-start;gap:12px;min-width:0}
.rdl-name{flex:1;min-width:0;font-size:14px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rdl-status{flex-shrink:0;font-size:12px;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f4f5f8);color:var(--dsw-alias-label-secondary,#667085)}
.rdl-status[data-s=active]{background:#e8f4ff;color:#1a6fbf}
.rdl-status[data-s=complete]{background:#e9f7ef;color:#207a4b}
.rdl-status[data-s=error]{background:#fdecec;color:#a83a3a}
.rdl-status[data-s=paused]{background:#fdf3e3;color:#8a5a00}
.rdl-bar{position:relative;height:6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,#eef0f5);overflow:hidden}
.rdl-bar>i{position:absolute;inset:0 auto 0 0;border-radius:4px;background:var(--dsh-plugin-workbench-accent,#4f6bdb);transition:width .3s ease}
.rdl-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#667085);min-width:0}
.rdl-error{font-size:12px;color:#a83a3a;overflow-wrap:anywhere}
.rdl-ops{display:flex;gap:6px;flex-wrap:wrap;flex-shrink:0}
.rdl-settings{display:flex;flex-direction:column;gap:18px;max-width:620px;padding-top:20px}
.rdl-field{display:flex;flex-direction:column;gap:6px}
.rdl-field>label{font-size:13px;font-weight:550}
.rdl-field>p{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,#667085)}
.rdl-field input[type=text],.rdl-field input[type=password]{height:36px;padding:0 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,#dfe2e9);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;font-size:13px;width:100%}
.rdl-check{display:flex;align-items:center;gap:9px;font-size:13px;cursor:pointer}
.rdl-check input{width:16px;height:16px;accent-color:var(--dsh-plugin-workbench-accent,#4f6bdb)}
.rdl-actions{display:flex;gap:10px;align-items:center;padding-top:4px}
.rdl-note{font-size:12px;color:var(--dsw-alias-label-secondary,#667085)}
.rdl-note[data-tone=ok]{color:#207a4b}
.rdl-note[data-tone=err]{color:#a83a3a}
@media(max-width:700px){.rdl-head{padding:16px 16px 12px}.rdl-body{padding:0 16px 20px}}
`;

    function useStyle() {
      useEffect(() => {
        if (document.getElementById(STYLE_ID)) return;
        const node = document.createElement('style');
        node.id = STYLE_ID;
        node.textContent = CSS;
        document.head.appendChild(node);
      }, []);
    }

    /* --------------------------------------------------------------- RPC */

    function useRpc(ctx) {
      return useCallback(
        async (endpoint, payload) => {
          const res = await fetch(`${API_CHANNEL}/${encodeURIComponent(String(endpoint))}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-raydl-client': 'dsh' },
            body: JSON.stringify(payload || {}),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (data?.ok === false) throw new Error(data.error?.message || '操作失败');
          return data?.value;
        },
        [ctx],
      );
    }

    /* ------------------------------------------------------------ 图标 */

    function DownloadIcon({ size = 18 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M12 3v11' }),
        h('path', { d: 'm7.5 9.5 4.5 4.5 4.5-4.5' }),
        h('path', { d: 'M4 16.5V20h16v-3.5' }),
      );
    }

    /* ------------------------------------------------------------ 设置面板 */

    function SettingsPane({ state, onSaved, onClose, call }) {
      const [form, setForm] = useState({
        rpcUrl: state?.config?.rpcUrl || '',
        secret: '',
        dir: state?.config?.dir || '',
        exePath: state?.config?.exePath || '',
        extensions: state?.config?.extensions || '',
        autoStart: state?.config?.autoStart !== false,
      });
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');

      const set = (key) => (event) => {
        const target = event.target;
        setForm((prev) => ({ ...prev, [key]: target.type === 'checkbox' ? target.checked : target.value }));
      };

      const save = async () => {
        setBusy(true);
        setNote('');
        try {
          await call('config', form);
          setNote('已保存');
          onSaved?.();
        } catch (error) {
          setNote(String(error?.message || error));
        } finally {
          setBusy(false);
        }
      };

      return h(
        'div',
        { className: 'rdl-settings' },
        h(
          'div',
          { className: 'rdl-field' },
          h('label', { htmlFor: 'rdl-rpc' }, 'RPC 地址'),
          h('input', { id: 'rdl-rpc', type: 'text', value: form.rpcUrl, onChange: set('rpcUrl'), placeholder: '留空 = 自动读 aria2.conf（推荐）', spellCheck: false }),
          h('p', null, '默认从 Rayburst 的 aria2.conf 读端口，一般不用填。'),
        ),
        h(
          'div',
          { className: 'rdl-field' },
          h('label', { htmlFor: 'rdl-secret' }, 'RPC 密钥'),
          h('input', { id: 'rdl-secret', type: 'password', value: form.secret, onChange: set('secret'), placeholder: state?.config?.hasSecret ? '已保存，留空则不修改' : '留空 = 自动读 aria2.conf', spellCheck: false }),
        ),
        h(
          'div',
          { className: 'rdl-field' },
          h('label', { htmlFor: 'rdl-dir' }, '下载目录'),
          h('input', { id: 'rdl-dir', type: 'text', value: form.dir, onChange: set('dir'), placeholder: state?.defaults?.dir || '留空 = 用 Rayburst 默认目录', spellCheck: false }),
        ),
        h(
          'div',
          { className: 'rdl-field' },
          h('label', { htmlFor: 'rdl-exe' }, 'Rayburst 程序路径'),
          h('input', { id: 'rdl-exe', type: 'text', value: form.exePath, onChange: set('exePath'), placeholder: state?.defaults?.exe || '留空 = 自动查找', spellCheck: false }),
          h('p', null, '自动拉起时用。找不到程序才会用到这个。'),
        ),
        h(
          'div',
          { className: 'rdl-field' },
          h('label', { htmlFor: 'rdl-ext' }, '链接白名单'),
          h('input', { id: 'rdl-ext', type: 'text', value: form.extensions, onChange: set('extensions'), spellCheck: false }),
          h('p', null, '逗号分隔的扩展名。点击这类链接时直接交给 Rayburst。'),
        ),
        h(
          'label',
          { className: 'rdl-check' },
          h('input', { type: 'checkbox', checked: form.autoStart, onChange: set('autoStart') }),
          'Rayburst 没在跑时自动拉起',
        ),
        h(
          'div',
          { className: 'rdl-actions' },
          h('button', { className: 'rdl-btn', type: 'button', onClick: save, disabled: busy }, busy ? '保存中…' : '保存'),
          h('button', { className: 'rdl-btn rdl-btn-ghost', type: 'button', onClick: onClose }, '返回'),
          note ? h('span', { className: 'rdl-note', 'data-tone': note === '已保存' ? 'ok' : 'err' }, note) : null,
        ),
      );
    }

    /* --------------------------------------------------------------- 面板 */

    function DownloadPane() {
      const ctx = usePluginContext();
      const call = useRpc(ctx);
      const [state, setState] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [view, setView] = useState('list');
      const [manualUrl, setManualUrl] = useState('');
      const alive = useRef(true);

      useStyle();

      const refresh = useCallback(async () => {
        try {
          const next = await call('state', {});
          if (!alive.current) return;
          setState(next);
          setError('');
        } catch (err) {
          if (!alive.current) return;
          setError(String(err?.message || err));
        }
      }, [call]);

      useEffect(() => {
        alive.current = true;
        refresh();
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          refresh();
        }, POLL_MS);
        return () => {
          alive.current = false;
          clearInterval(timer);
        };
      }, [refresh]);

      const act = async (op, gid) => {
        setBusy(`${op}:${gid || ''}`);
        try {
          await call('op', { op, gid });
          await refresh();
        } catch (err) {
          setError(String(err?.message || err));
        } finally {
          setBusy('');
        }
      };

      const addManual = async () => {
        const url = manualUrl.trim();
        if (!url) return;
        setBusy('add:');
        try {
          await call('add', { url });
          setManualUrl('');
          await refresh();
        } catch (err) {
          setError(String(err?.message || err));
        } finally {
          setBusy('');
        }
      };

      const tasks = state?.tasks || [];
      const running = state?.rayburst?.running;
      const version = state?.rayburst?.version;

      const head = h(
        'div',
        { className: 'rdl-head' },
        h('h2', { className: 'rdl-title' }, '下载'),
        h(
          'span',
          { className: 'rdl-badge' },
          h('i', { className: 'rdl-dot', 'data-on': running ? 'true' : 'false' }),
          running ? `Rayburst ${version || ''}`.trim() : 'Rayburst 未运行',
        ),
        h('div', { className: 'rdl-spacer' }),
        view === 'list'
          ? h('button', { className: 'rdl-btn', type: 'button', onClick: () => setView('settings') }, '设置')
          : null,
        h('button', { className: 'rdl-btn', type: 'button', onClick: refresh, disabled: !running }, '刷新'),
      );

      if (view === 'settings') {
        return h(
          'div',
          { className: 'rdl' },
          head,
          h('div', { className: 'rdl-body' }, h(SettingsPane, { state, call, onSaved: refresh, onClose: () => setView('list') })),
        );
      }

      const body = h(
        'div',
        { className: 'rdl-body' },
        error
          ? h('div', { className: 'rdl-error', style: { padding: '12px 0' } }, error)
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', padding: '14px 0 6px' } },
          h('input', {
            type: 'text',
            value: manualUrl,
            onChange: (event) => setManualUrl(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') addManual();
            },
            placeholder: '粘贴 http / https 链接，回车交给 Rayburst',
            spellCheck: false,
            style: { flex: 1, height: '36px', padding: '0 11px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l3,#dfe2e9)', background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'inherit', font: 'inherit', fontSize: '13px' },
          }),
          h('button', { className: 'rdl-btn', type: 'button', onClick: addManual, disabled: busy === 'add:' || !manualUrl.trim() }, busy === 'add:' ? '提交中…' : '添加'),
        ),
        tasks.length === 0
          ? h(
              'div',
              { className: 'rdl-empty' },
              h(DownloadIcon, { size: 30 }),
              h('strong', null, running ? '还没有下载任务' : 'Rayburst 没有运行'),
              h('span', null, running ? '粘贴一个链接，或者让我（AI）用 rayburst_download 帮你下。' : '点一下刷新，或者打开 Rayburst；开了自动拉起的话，交任务时会自己启动。'),
            )
          : h(
              'div',
              { className: 'rdl-list' },
              tasks.map((task) =>
                h(
                  'div',
                  { className: 'rdl-item', key: task.gid },
                  h(
                    'div',
                    { className: 'rdl-item-top' },
                    h('span', { className: 'rdl-name', title: task.name || task.gid }, task.name || task.gid),
                    h('span', { className: 'rdl-status', 'data-s': task.status }, STATUS_LABEL[task.status] || task.status),
                  ),
                  h('div', { className: 'rdl-bar' }, h('i', { style: { width: `${percentOf(task)}%` } })),
                  h(
                    'div',
                    { className: 'rdl-meta' },
                    h('span', null, `${percentOf(task)}%`),
                    h('span', null, `${formatBytes(task.bytes)} / ${formatBytes(task.total)}`),
                    formatSpeed(task.speed) ? h('span', null, formatSpeed(task.speed)) : null,
                    task.dir ? h('span', { title: task.dir, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '320px' } }, task.dir) : null,
                  ),
                  shortError(task) ? h('div', { className: 'rdl-error' }, shortError(task)) : null,
                  h(
                    'div',
                    { className: 'rdl-ops' },
                    task.status === 'active' || task.status === 'waiting'
                      ? h('button', { className: 'rdl-btn rdl-btn-sm', type: 'button', disabled: busy === `pause:${task.gid}`, onClick: () => act('pause', task.gid) }, '暂停')
                      : null,
                    task.status === 'paused'
                      ? h('button', { className: 'rdl-btn rdl-btn-sm', type: 'button', disabled: busy === `resume:${task.gid}`, onClick: () => act('resume', task.gid) }, '继续')
                      : null,
                    task.status === 'complete'
                      ? h('button', { className: 'rdl-btn rdl-btn-sm', type: 'button', disabled: busy === `reveal:${task.gid}`, onClick: () => act('reveal', task.gid) }, '在文件夹中显示')
                      : null,
                    task.status === 'error'
                      ? h('button', { className: 'rdl-btn rdl-btn-sm', type: 'button', disabled: busy === `resume:${task.gid}`, onClick: () => act('resume', task.gid) }, '重试')
                      : null,
                    h('button', { className: 'rdl-btn rdl-btn-sm rdl-btn-danger', type: 'button', disabled: busy === `remove:${task.gid}`, onClick: () => act('remove', task.gid) }, '移除'),
                  ),
                ),
              ),
            ),
        tasks.some((task) => ['complete', 'error', 'removed'].includes(task.status))
          ? h(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end', paddingTop: '16px' } },
              h('button', { className: 'rdl-btn rdl-btn-sm rdl-btn-ghost', type: 'button', onClick: () => act('clearStopped') }, '清空已结束'),
            )
          : null,
      );

      return h('div', { className: 'rdl' }, head, body);
    }

    /* ------------------------------------------------- 拿到插件自身的 ctx */

    let pluginContext = null;
    function usePluginContext() {
      return pluginContext;
    }

    /* ------------------------------------------------------------- apply */

    return {
      inject: ['slots', 'connection'],
      apply(ctx) {
        pluginContext = ctx;

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PLUGIN_ID,
              inject: () => ({ plugin: PLUGIN_ID }),
            },
            DownloadPane,
          ),
        );

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PLUGIN_ID,
              order: 22,
              label: () => '下载',
            },
            DownloadIcon,
          ),
        );

        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: `${PLUGIN_ID}-intercept`,
              order: 900,
            },
            InterceptorBridge,
          ),
        );
      },
    };
  },
});
