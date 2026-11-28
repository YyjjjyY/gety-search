const {
  Component, FileSystemAdapter, MarkdownRenderer, Modal, Notice, Plugin, PluginSettingTab,
  SecretComponent, Setting, TFile, TFolder, addIcon, getLinkpath, loadPdfJs,
} = require('obsidian');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { fileURLToPath, pathToFileURL } = require('node:url');

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:31226/api/v1',
  secretName: '',
  defaultFolders: '',
};
const RESULT_LIMIT = 30;
const PREVIEW_FILE_LIMIT = 40 * 1024 * 1024;
const LOCAL_OFFICE_LIMIT = 512 * 1024 * 1024;
const LOCAL_PSD_LIMIT = 256 * 1024 * 1024;
const OFFICE_FORMATS = new Map([
  ...['doc', 'docx', 'docm', 'rtf'].map((extension) => [extension, 'word']),
  ...['xls', 'xlsx', 'xlsm', 'xlsb'].map((extension) => [extension, 'excel']),
  ...['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'ppsm', 'pot', 'potx'].map((extension) => [extension, 'powerpoint']),
]);
const LOOPBACKS = new Set(['localhost', '127.0.0.1', '[::1]']);
const OPENABLE_EXTENSIONS = new Set(
  'pdf ofd doc docx docm wps rtf xls xlsx xlsm xlsb et csv tsv ppt pptx pptm pps ppsx ppsm dps md txt psd psb jpg jpeg png webp gif bmp tif tiff svg avif ico aprx qgz dwg dxf shp geojson kml kmz'.split(' '),
);
const GETY_ICON = '<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round">'
  + '<ellipse cx="44" cy="48" rx="20" ry="16" transform="rotate(-16 44 48)"/>'
  + '<path d="M66 34l-5 29c-3 16-16 24-33 17m34-61 2 5m10-12-1 8m12-2-5 5"/></g>';

class GetySearchPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.addSettingTab(new GetySettingsTab(this.app, this));
    addIcon('gety-search-ribbon', GETY_ICON);
    this.addRibbonIcon('gety-search-ribbon', 'Gety 全文搜索', () => this.showSearch(''));
    this.addCommand({
      id: 'search', name: '全文搜索', callback: () => this.showSearch(''),
    });
    this.addCommand({
      id: 'search-selection', name: '搜索选中的文字',
      editorCallback: (editor) => this.showSearch(editor.getSelection().trim()),
    });
  }

  onunload() {
    this.modal?.close();
  }

  showSearch(query) {
    this.modal?.close();
    this.modal = new GetySearchModal(this, query);
    this.modal.open();
  }

  vaultPath() {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
  }

  vaultFile(filePath) {
    const root = this.vaultPath();
    if (!filePath || !root) return null;
    const relative = path.relative(root, filePath);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return null;
    const entry = this.app.vault.getAbstractFileByPath(relative.split(path.sep).join('/'));
    return entry instanceof TFile ? entry : null;
  }

  asset(filename) {
    return path.join(this.vaultPath(), this.app.vault.configDir, 'plugins', this.manifest.id, filename);
  }

  convertPreview(result, target, extension, format, signal) {
    const pending = (this.conversion ?? Promise.resolve()).then(() =>
      renderOnWindows(this, result, target, extension, format, signal));
    this.conversion = pending.catch(() => {});
    return pending;
  }

  request(route, options) {
    const { baseUrl, secretName } = this.settings;
    const token = secretName && this.app.secretStorage.getSecret(secretName);
    if (!token?.trim()) throw new Error('请先在 Obsidian → 设置 → Gety Search 中选择 Gety API 密钥。');
    return getyRequest(baseUrl, token, route, options);
  }

  async sources(signal) {
    return connectorOptions(await this.request('/connectors', { signal }));
  }

  async openTarget(target, kind) {
    const { shell } = require('electron');
    if (!target.filePath) {
      await shell.openExternal(target.url);
      return false;
    }

    const entry = this.vaultFile(target.filePath);
    if (entry && ['md', 'pdf', 'canvas'].includes(entry.extension)) {
      await this.app.workspace.getLeaf('tab').openFile(entry);
      return true;
    }

    if (kind === 'folder') {
      const error = await shell.openPath(target.filePath);
      if (error) throw new Error(error);
      return false;
    }

    const extension = path.extname(target.filePath).slice(1).toLowerCase();
    if (!OPENABLE_EXTENSIONS.has(extension)) {
      shell.showItemInFolder(target.filePath);
      return false;
    }
    const error = await shell.openPath(target.filePath);
    if (error) throw new Error(error);
    return false;
  }
}

class GetySettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    containerEl.empty();
    const bind = (control, setting) => control
      .setValue(plugin.settings[setting])
      .onChange(async (value) => {
        plugin.settings[setting] = value;
        try {
          await plugin.saveData(plugin.settings);
        } catch {
          new Notice('Gety 设置保存失败。');
        }
      });

    new Setting(containerEl).setName('本机 Gety API 地址')
      .setDesc('默认端口 31226。这里填写 Gety API 面板显示的 Base URL。')
      .addText((text) => bind(text.setPlaceholder(DEFAULTS.baseUrl), 'baseUrl'));
    new Setting(containerEl).setName('Gety API 密钥')
      .setDesc('在 Gety → 设置 → AI 集成 → 更多方式 → API 中创建集成，然后在这里创建或选择密钥。')
      .addComponent((el) => bind(new SecretComponent(this.app, el), 'secretName'));
    new Setting(containerEl).setName('常用搜索目录')
      .setDesc('每行填一个已被 Gety 索引的绝对路径，可在搜索时切换到此范围。')
      .addTextArea((area) => bind(area.setPlaceholder('E:\\项目\\动态维护'), 'defaultFolders'));
    const status = containerEl.createDiv({ cls: 'gety-search-status', attr: { role: 'status' } });
    new Setting(containerEl).setName('测试连接')
      .setDesc('验证 API 地址、密钥及可访问的 Gety 来源。')
      .addButton((button) => button.setButtonText('测试连接').onClick(async () => {
        button.setDisabled(true);
        status.setText('正在连接 Gety…');
        try {
          const sources = await plugin.sources();
          status.setText('连接成功，读取到 ' + sources.length + ' 个来源。');
        } catch (error) {
          status.setText(error.message);
        } finally {
          button.setDisabled(false);
        }
      }));
  }
}

class SearchWindow {
  constructor(modal, title, workspaceRoot) {
    this.modal = modal;
    const document = modal.ownerDocument;
    this.window = document.defaultView;
    this.noteArea = workspaceRoot?.ownerDocument === document
      ? workspaceRoot : document.querySelector('.workspace-split.mod-root');
    this.onViewportResize = () => this.place();
    this.window.addEventListener('resize', this.onViewportResize);
    const { innerHeight } = this.window;
    this.widths = {};
    this.height = Math.round(innerHeight * 0.644);
    title.addClass('gety-search-drag-handle');
    title.title = '拖动标题可移动窗口';
    this.bindPointer(title, (bounds, dx, dy) => {
      this.center = bounds.left + bounds.width / 2 + dx;
      this.top = bounds.top + dy;
      this.place();
    });
    this.grip = modal.createDiv({
      cls: 'gety-search-resize-handle',
      attr: { 'aria-hidden': 'true' },
    });
    this.bindPointer(this.grip, (bounds, dx, dy) => {
      const availableWidth = this.window.innerWidth - bounds.left - 12;
      const width = Math.min(availableWidth, Math.max(this.minimumWidth(), bounds.width + dx));
      const height = Math.min(bounds.height + dy, this.window.innerHeight - bounds.top - 12);
      if (this.preview) this.previewHeight = Math.max(330, height);
      else if (this.hasResults) this.height = Math.max(330, height);
      else this.compactHeight = Math.max(0, height);
      this.center = bounds.left + width / 2;
      this.top = bounds.top;
      this.widths[this.widthMode()] = width;
      this.place();
    });
    this.place();
    this.resizeObserver = new this.window.ResizeObserver(this.onViewportResize);
    this.resizeObserver.observe(this.modal);
    if (this.noteArea) this.resizeObserver.observe(this.noteArea);
  }

  bindPointer(handle, update) {
    let start;
    const options = { signal: (this.events ??= new AbortController()).signal };
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      const bounds = this.modal.getBoundingClientRect();
      start = { id: event.pointerId, x: event.clientX, y: event.clientY, bounds };
      handle.setPointerCapture(event.pointerId);
    }, options);
    handle.addEventListener('pointermove', (event) => {
      if (start?.id === event.pointerId) update(start.bounds, event.clientX - start.x, event.clientY - start.y);
    }, options);
    handle.addEventListener('lostpointercapture', () => { start = null; }, options);
  }

  compactWidth() {
    return this.window.innerWidth / 2;
  }

  minimumWidth(compactWidth = this.compactWidth()) {
    if (this.preview) return 610;
    return this.hasResults ? 360 : Math.min(360, compactWidth);
  }

  widthMode() {
    return this.preview ? 'preview' : this.hasResults ? 'results' : 'compact';
  }

  place() {
    const { innerWidth, innerHeight } = this.window;
    const noteBounds = this.noteArea?.getBoundingClientRect();
    const compactWidth = this.compactWidth();
    const noteBasedResultsWidth = (noteBounds?.width || innerWidth) / 2 + 160;
    const defaultResultsWidth = Math.max(compactWidth, noteBasedResultsWidth,
      Math.min(1106, Math.max(680, Math.round(innerWidth * 0.672))));
    const resultsWidth = this.widths.results ?? defaultResultsWidth;
    const defaults = {
      compact: compactWidth,
      results: resultsWidth,
      preview: resultsWidth + Math.min(160, Math.round(resultsWidth * 0.16)),
    };
    const mode = this.widthMode();
    const width = Math.min(innerWidth - 24, Math.max(this.minimumWidth(compactWidth), this.widths[mode] ?? defaults[mode]));
    const maxHeight = innerHeight - 24;
    const defaultPreview = this.preview && this.previewHeight == null;
    const previewExtension = 230;
    const height = this.preview ? this.previewHeight ?? this.height + 100 + previewExtension : this.height;
    this.modal.style.width = width + 'px';
    this.modal.style.height = this.hasResults ? Math.min(maxHeight, Math.max(330, height)) + 'px' : 'auto';
    this.modal.style.minHeight = this.hasResults || !this.compactHeight ? '' : Math.min(maxHeight, this.compactHeight) + 'px';
    const center = this.center ?? (noteBounds?.width ? noteBounds.left + noteBounds.width / 2 : innerWidth / 2);
    const left = Math.max(12, Math.min(center - width / 2, innerWidth - width - 12));
    const centeredHeight = defaultPreview ? Math.min(maxHeight, Math.max(330, height - previewExtension))
      : this.hasResults ? this.modal.offsetHeight : this.height;
    const centeredTop = (innerHeight - centeredHeight) / 2;
    const top = Math.max(12, Math.min(this.top ?? centeredTop, innerHeight - this.modal.offsetHeight - 12));
    Object.assign(this.modal.style, { left: left + 'px', top: top + 'px' });
  }

  setResults(visible) {
    this.hasResults = visible;
    this.place();
  }

  setPreview(visible) {
    this.preview = visible;
    this.place();
  }

  destroy() {
    this.events.abort();
    this.resizeObserver.disconnect();
    this.window.removeEventListener('resize', this.onViewportResize);
    this.grip.remove();
  }
}

class GetySearchModal extends Modal {
  constructor(plugin, initialQuery) {
    super(plugin.app);
    this.plugin = plugin;
    this.initialQuery = initialQuery;
  }

  onOpen() {
    this.modalEl.addClass('gety-search-modal');
    this.titleEl.setText('Gety 全文搜索');
    this.contentEl.empty();
    this.controller = null;
    this.windowLayout = new SearchWindow(this.modalEl, this.titleEl, this.app.workspace.rootSplit?.containerEl);

    const form = this.contentEl.createEl('form', { cls: 'gety-search-form' });
    const bar = form.createDiv({ cls: 'gety-search-bar' });
    this.query = bar.createEl('input', {
      type: 'search', attr: { 'aria-label': '搜索关键词', placeholder: '关键词、文号或条款内容' },
    });
    this.query.value = this.initialQuery;
    bar.createEl('button', { type: 'submit', cls: 'mod-cta', text: '搜索' });

    const optionsRow = form.createDiv({ cls: 'gety-search-options gety-search-options-row' });
    const options = optionsRow.createDiv({ cls: 'gety-search-options gety-search-filters' });
    const scopeLabel = options.createEl('label', { text: '范围 ' });
    this.folderScopeEl = scopeLabel.createEl('select');
    this.folderScopeEl.createEl('option', { text: '全部已索引来源', attr: { value: 'all' } });
    const vaultPath = this.plugin.vaultPath();
    if (vaultPath) {
      this.folderScopeEl.createEl('option', { text: '当前 Obsidian 库', attr: { value: 'vault' } });
    }
    if (this.plugin.settings.defaultFolders.trim()) {
      this.folderScopeEl.createEl('option', { text: '常用搜索目录', attr: { value: 'default' } });
    }
    this.folderScopeEl.createEl('option', { text: '指定目录', attr: { value: 'custom' } });
    this.folderScopeEl.value = vaultPath ? 'vault' : 'all';
    const semanticLabel = options.createEl('label');
    this.semantic = semanticLabel.createEl('input', { type: 'checkbox' });
    this.semantic.checked = false;
    semanticLabel.appendText(' 语义搜索');
    const notesLabel = options.createEl('label');
    this.notesOnly = notesLabel.createEl('input', { type: 'checkbox' });
    this.notesOnly.checked = false;
    notesLabel.appendText(' 仅笔记');

    const sources = options.createDiv({ cls: 'gety-search-options gety-search-sources' });
    const sourceLabel = sources.createEl('label', { text: '来源 ' });
    this.source = sourceLabel.createEl('select');
    this.source.createEl('option', { text: '全部来源', attr: { value: '' } });
    this.source.value = '';
    const loadButton = sources.createEl('button', { type: 'button', text: '加载来源' });
    this.status = options.createSpan({ cls: 'gety-search-status', attr: { role: 'status' } });
    const sourceStatus = options.createSpan({ cls: 'gety-search-status', attr: { role: 'status' } });
    loadButton.addEventListener('click', () => void this.loadSources(loadButton, sourceStatus));

    const sortLabel = optionsRow.createEl('label', { cls: 'gety-search-sort', text: '排序 ' });
    this.sort = sortLabel.createEl('select');
    this.sort.createEl('option', { text: '相关性', attr: { value: 'default' } });
    this.sort.createEl('option', { text: '最近更新', attr: { value: 'update_time' } });
    this.sort.value = 'default';

    this.folderInput = form.createEl('input', {
      type: 'text', cls: 'gety-search-folder',
      attr: { 'aria-label': '指定目录', placeholder: '输入 Gety 已索引的目录绝对路径' },
    });
    this.folderInput.hidden = true;
    this.folderScopeEl.addEventListener('change', () => {
      this.folderInput.hidden = this.folderScopeEl.value !== 'custom';
      if (!this.folderInput.hidden) this.folderInput.focus();
    });

    this.notesOnly.addEventListener('change', () => {
      const enabled = this.notesOnly.checked;
      if (enabled) this.previousScope = this.folderScopeEl.value;
      this.folderScopeEl.value = enabled ? 'vault' : this.previousScope;
      this.folderScopeEl.disabled = enabled;
      this.semantic.disabled = enabled;
      sources.hidden = enabled;
      sourceStatus.hidden = enabled;
      this.folderInput.hidden = enabled || this.folderScopeEl.value !== 'custom';
      if (this.query.value.trim()) void this.runSearch();
      else {
        this.controller?.abort();
        this.clearResults();
        this.status.setText('');
      }
    });

    this.layout = this.contentEl.createDiv({ cls: 'gety-search-layout' });
    this.results = this.layout.createEl('ul', { cls: 'gety-search-results', attr: { 'aria-label': '搜索结果' } });
    this.results.hidden = true;
    this.preview = new GetyPreview(this.layout, this.plugin, () => {
      this.showPreview(false);
      (this.selectedRow ?? this.query).focus({ preventScroll: true });
    });
    this.query.addEventListener('keydown', (event) => {
      const row = this.selectedRow ?? this.results.firstElementChild;
      if (event.key !== 'ArrowDown' || event.isComposing || !row) return;
      event.preventDefault();
      event.stopPropagation();
      row.focus();
    });
    this.results.addEventListener('keydown', (event) => {
      const row = event.target.closest('.gety-search-result');
      if (row !== event.target) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        row.click();
        return;
      }
      const next = {
        ArrowUp: row.previousElementSibling,
        ArrowDown: row.nextElementSibling,
        Home: this.results.firstElementChild,
        End: this.results.lastElementChild,
      }[event.key];
      if (!next || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      next.focus();
    });
    form.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.isComposing) event.preventDefault();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.runSearch();
    });
    this.query.focus();
    if (this.initialQuery) void this.runSearch();
  }

  onClose() {
    this.controller?.abort();
    this.sourceController?.abort();
    this.windowLayout?.destroy();
    this.preview.resizeObserver.disconnect();
    this.preview.close();
    this.contentEl.empty();
    if (this.plugin.modal === this) this.plugin.modal = null;
  }

  showPreview(visible) {
    this.preview.panel.hidden = !visible;
    this.layout.classList.toggle('gety-search-with-preview', visible);
    this.windowLayout.setPreview(visible);
    if (!visible) this.preview.reset('');
  }

  clearResults() {
    this.selectedRow = null;
    this.results.hidden = true;
    this.results.empty();
    this.showPreview(false);
    this.windowLayout.setResults(false);
  }

  async loadSources(button, status) {
    this.sourceController?.abort();
    const controller = new AbortController();
    this.sourceController = controller;
    button.disabled = true;
    status.setText('正在加载来源…');
    try {
      const names = await this.plugin.sources(controller.signal);
      if (controller.signal.aborted) return;
      const selected = this.source.value;
      this.source.empty();
      this.source.createEl('option', { text: '全部来源', attr: { value: '' } });
      for (const name of names) this.source.createEl('option', { text: name, attr: { value: name } });
      this.source.value = names.includes(selected) ? selected : '';
      status.setText('已加载 ' + names.length + ' 个来源。');
    } catch (error) {
      if (!controller.signal.aborted) status.setText(error.message);
    } finally {
      if (!controller.signal.aborted) button.disabled = false;
    }
  }

  async runSearch() {
    const query = this.query.value.trim();
    if (!query) {
      this.query.focus();
      return;
    }
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.clearResults();
    const notesOnly = this.notesOnly.checked;
    this.status.setText(notesOnly ? '正在搜索当前 Obsidian 库…' : '正在搜索 Gety…');

    try {
      const settings = this.plugin.settings;
      let folders = [];
      if (this.folderScopeEl.value === 'default') folders = settings.defaultFolders.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
      if (this.folderScopeEl.value === 'custom') folders = [this.folderInput.value.trim()];
      if (folders.some((folder) => !path.isAbsolute(folder))) {
        throw new Error('请输入目录的绝对路径，例如 E:\\项目\\动态维护。');
      }
      const payload = {
        query,
        limit: RESULT_LIMIT,
        semantic_search: this.semantic.checked,
        sort_by: this.sort.value,
        sort_order: 'descending',
        ...(folders.length ? { folders } : {}),
        ...(this.source.value ? { connector_names_filter: [this.source.value] } : {}),
      };
      let search;
      if (notesOnly) search = await searchNotes(this.plugin, payload, controller.signal);
      else if (this.folderScopeEl.value === 'vault') search = await this.searchVault(payload, controller.signal);
      else search = await this.searchFolders(payload, folders, controller.signal);
      if (controller.signal.aborted) return;
      const summary = search.matches.length
        ? '找到 ' + search.matches.length + ' 条结果。'
        : notesOnly ? '当前库没有找到匹配的笔记、文件夹或引用附件。' : '没有找到结果。可检查附件是否已被 Gety 索引。';
      this.status.setText(search.warning ? summary + ' ' + search.warning : summary);
      const terms = queryTerms(query);
      for (const result of search.matches) this.renderResult(result, terms);
      if (this.results.firstElementChild) {
        this.results.firstElementChild.tabIndex = 0;
        this.results.hidden = false;
        this.windowLayout.setResults(true);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.status.setText(error.message);
      }
    }
  }

  async searchFolders(payload, folders, signal) {
    const remote = Promise.resolve().then(() => this.plugin.request('/search', { signal, payload })).then(normalizeResults);
    if (!folders.length || payload.connector_names_filter) return { matches: await remote };
    const [indexed, local] = await Promise.allSettled([remote, scanPreviewNames(folders, payload.query, signal)]);
    if (indexed.status === 'rejected' && !local.value?.matches.length) throw indexed.reason;
    const matches = mergeResults(indexed.value ?? [], local.value?.matches ?? []);
    if (payload.sort_by === 'update_time') matches.sort((a, b) => b.updated - a.updated);
    const warning = indexed.status === 'rejected' ? 'Gety 搜索失败，已显示本机文件名命中。'
      : local.value?.truncated ? '本机文件名搜索已达到扫描上限，可缩小指定目录。' : '';
    return { matches, warning };
  }

  async searchVault(payload, signal) {
    const root = this.plugin.vaultPath();
    const gety = (folders, limit, filters = {}) => this.plugin.request('/search', {
      signal, payload: { ...payload, folders, limit, ...filters },
    });
    const index = await readVault(this.app.vault, root, payload.query, signal);
    if (signal.aborted) return { matches: [] };

    const folderGroups = [...index.attachments.keys()];
    const requests = [{ folders: [root], local: true }];
    for (let offset = 0; offset < folderGroups.length; offset += 10) {
      requests.push({ folders: folderGroups.slice(offset, offset + 10), local: false });
    }
    const remote = await mapInBatches(requests, 3, signal, async (request) => {
      const allowed = (result) => {
        const key = localFileKey(result.location);
        return request.local ? !!key && insideFolder(root, key) : index.linkedPaths.has(key);
      };
      const response = await gety(request.folders, 100);
      const results = normalizeResults(response);
      const accepted = results.filter(allowed);
      const truncated = isTruncated(response, results, 100);
      if (request.local || !truncated) return { results: accepted, incomplete: truncated };

      const found = new Set(accepted.map((result) => localFileKey(result.location)));
      let incomplete = false;
      for (const folder of request.folders) {
        if (signal.aborted) break;
        if (index.attachments.get(folder).every((file) => found.has(file))) continue;
        const scoped = await gety([folder], 100);
        const scopedResults = normalizeResults(scoped);
        for (const result of scopedResults.filter(allowed)) {
          const key = localFileKey(result.location);
          if (!found.has(key)) accepted.push(result);
          found.add(key);
        }
        if (!isTruncated(scoped, scopedResults, 100)) continue;
        const remaining = index.attachments.get(folder).filter((file) => !found.has(file));
        const lookups = await mapInBatches(remaining, 3, signal, async (file) => {
          const title = path.basename(file, path.extname(file)).replace(/"/g, '').trim();
          if (!title) return { incomplete: true };
          const byTitle = await gety([folder], 12, { query: '"' + title + '"', semantic_search: false });
          const exactFile = normalizeResults(byTitle).find((result) => localFileKey(result.location) === file);
          if (!exactFile?.route) return { incomplete: true };
          const detail = await this.plugin.request(exactFile.route, { signal });
          const text = documentText(detail);
          if (!text) return { incomplete: true };
          const at = closestLiteral(text, queryTerms(payload.query), 0);
          if (at < 0) return {};
          const start = Math.max(0, at - 85);
          exactFile.snippets = [{ text: text.slice(start, at + 155), offset: start, page: null, ranges: [] }];
          return { match: exactFile };
        });
        for (const lookup of lookups) {
          if (lookup.value?.match) accepted.push(lookup.value.match);
          if (lookup.status === 'rejected' || lookup.value?.incomplete) incomplete = true;
        }
      }
      return { results: accepted, incomplete };
    });
    const local = payload.connector_names_filter ? [] : [...index.noteMatches, ...index.nameMatches];
    const combined = mergeResults(remote.flatMap((result) => result.value?.results ?? []), local);
    if (payload.sort_by === 'update_time') combined.sort((a, b) => b.updated - a.updated);
    const failure = remote.find((item) => item.status === 'rejected');
    const warning = failure ? '部分附件查询失败。' + failure.reason.message
      : remote.some((item) => item.value?.incomplete) ? '部分目录的命中超过 Gety 本次返回数量，可以缩小关键词范围。'
        : index.failedReads ? '有 ' + index.failedReads + ' 篇笔记暂时无法读取。' : '';
    return { matches: combined, warning };
  }

  renderResult(result, terms) {
    const row = this.results.createEl('li', { cls: 'gety-search-result', attr: { tabindex: '-1' } });
    const heading = row.createDiv({ cls: 'gety-search-result-header' });
    appendHighlights(heading.createEl('strong'), result.title, matchRanges(result.title, terms));
    const actions = heading.createDiv({ cls: 'gety-search-actions' });
    const target = parseTarget(result.location);
    if (target) {
      const open = actions.createEl('button', { type: 'button', text: result.kind === 'folder' ? '打开文件夹' : '打开原件' });
      open.addEventListener('click', async () => {
        try {
          if (await this.plugin.openTarget(target, result.kind)) this.close();
        } catch (error) {
          new Notice(`打开失败。${error.message}`);
        }
      });
      const copy = actions.createEl('button', { type: 'button', text: '复制链接' });
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(markdownLink(result.title, target.url));
          new Notice('已复制原件的 Markdown 链接。');
        } catch {
          new Notice('复制失败。');
        }
      });
    }
    if (result.location) row.createDiv({ cls: 'gety-search-location', text: target?.filePath || result.location });
    for (const snippet of result.snippets) {
      const el = row.createDiv({ cls: 'gety-search-snippet' });
      const matches = matchRanges(snippet.text, terms);
      appendHighlights(el, snippet.text, matches.length ? matches : snippet.ranges);
    }
    row.addEventListener('click', (event) => {
      if (event.target.closest('button') || (this.selectedRow === row && !this.preview.panel.hidden)) return;
      this.results.firstElementChild.tabIndex = -1;
      if (this.selectedRow) {
        this.selectedRow.tabIndex = -1;
        this.selectedRow.removeAttribute('aria-current');
      }
      this.selectedRow = row;
      row.tabIndex = 0;
      row.setAttribute('aria-current', 'true');
      this.showPreview(true);
      row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      void this.preview.open(result, target, terms);
    });
  }
}

class GetyPreview {
  constructor(parent, plugin, onClose) {
    this.plugin = plugin;
    const panel = parent.createEl('aside', { cls: 'gety-search-preview', attr: { 'aria-label': '结果预览' } });
    this.panel = panel;
    panel.hidden = true;
    const header = panel.createDiv({ cls: 'gety-search-preview-header' });
    this.title = header.createEl('strong');
    this.toolbar = header.createDiv({ cls: 'gety-search-preview-tools' });
    const button = (group, label, text, action) => {
      const el = group.createEl('button', { type: 'button', text, attr: { 'aria-label': label, title: label } });
      el.addEventListener('click', action);
      return el;
    };
    this.hitNavigator = this.toolbar.createDiv({
      cls: 'gety-search-tool-group', attr: { role: 'group', 'aria-label': '文件内命中' },
    });
    this.previousHit = button(this.hitNavigator, '上一处命中', '‹', () => this.jumpToHit(this.hitNeighbor(-1)));
    this.hitLabel = this.hitNavigator.createSpan({ attr: { 'aria-live': 'polite' } });
    this.nextHit = button(this.hitNavigator, '下一处命中', '›', () => this.jumpToHit(this.hitNeighbor(1)));
    const magnify = this.toolbar.createDiv({ cls: 'gety-search-tool-group' });
    this.zoomOut = button(magnify, '缩小', '−', () => this.change(this.page, this.zoom - 0.25));
    this.zoomReset = button(magnify, '重置缩放', '100%', () => this.change(this.page, 1));
    this.zoomIn = button(magnify, '放大', '+', () => this.change(this.page, this.zoom + 0.25));
    button(header, '关闭预览', '×', onClose).addClass('gety-search-preview-close');
    this.viewport = panel.createDiv({
      cls: 'gety-search-preview-viewport',
      attr: { tabindex: '0', 'aria-label': '预览页面，按住 Ctrl 滚动滚轮缩放' },
    });
    this.excerpt = panel.createDiv({ cls: 'gety-search-preview-excerpt' });
    const footer = panel.createDiv({ cls: 'gety-search-preview-footer' });
    this.status = footer.createDiv({ cls: 'gety-search-preview-meta', attr: { role: 'status' } });
    this.pager = footer.createDiv({
      cls: 'gety-search-tool-group', attr: { role: 'group', 'aria-label': '预览页码' },
    });
    this.previous = button(this.pager, '上一页', '‹', () => this.change(this.page - 1, this.zoom));
    this.pageLabel = this.pager.createSpan({ attr: { 'aria-live': 'polite' } });
    this.next = button(this.pager, '下一页', '›', () => this.change(this.page + 1, this.zoom));
    this.viewport.addEventListener('wheel', (event) => {
      if (!event.ctrlKey || !this.source ||
        !event.target.closest('.gety-search-sheet, .gety-search-preview-text, .gety-search-preview-markdown')) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1;
      if (!event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = Math.min(160, Math.max(-160, event.deltaY * unit));
      this.change(this.page, this.zoom * Math.exp(-delta * 0.0015), event);
    }, { passive: false });
    const resize = new panel.ownerDocument.defaultView.ResizeObserver(() => {
      const width = this.viewport.clientWidth;
      const height = this.viewport.offsetHeight;
      if (!width || !height || (width === this.width && height === this.height)) return;
      this.width = width;
      this.height = height;
      clearTimeout(this.fitTimer);
      const source = this.source;
      if (!source?.fitPage) return;
      this.fitTimer = setTimeout(() => {
        if (this.source !== source) return;
        const fit = this.zoom === 1;
        this.repaint({ locate: fit, focus: fit ? null : this.pageFocus() });
      }, 130);
    });
    resize.observe(this.viewport);
    this.resizeObserver = resize;
  }

  close() {
    clearTimeout(this.fitTimer);
    this.controller?.abort();
    this.renderController?.abort();
    this.source = null;
    this.noteComponent?.unload();
    this.noteComponent = null;
  }

  reset(message) {
    this.close();
    this.title.setText('预览');
    this.title.removeAttribute('title');
    this.toolbar.hidden = true;
    this.pager.hidden = true;
    this.message(message);
    this.setStatus('');
    this.excerpt.empty();
  }

  message(text) {
    this.viewport.empty();
    this.viewport.createDiv({ cls: 'gety-search-preview-message', text });
  }

  setStatus(text) {
    this.status.hidden = !text;
    this.status.setText(text);
  }

  async open(result, target, terms) {
    this.reset('正在加载预览…');
    this.title.empty();
    appendHighlights(this.title, result.title, matchRanges(result.title, terms));
    this.title.title = result.title;
    if (result.kind === 'folder' || result.kind === 'reference') {
      this.viewport.empty();
      const detail = this.viewport.createDiv({ cls: 'gety-search-preview-message' });
      detail.createEl('strong', { text: result.kind === 'folder' ? '文件夹' : '笔记引用的附件' });
      detail.createDiv({ cls: 'gety-search-location', text: target?.filePath || result.location });
      if (result.notePath) detail.createDiv({ cls: 'gety-search-location', text: '引用笔记 ' + result.notePath });
      return;
    }
    this.controller = new AbortController();
    const { signal } = this.controller;
    const hit = result.snippets[0];
    const extension = path.extname(target?.filePath || result.title).slice(1).toLowerCase();
    const note = result.file ?? (extension === 'md' ? this.plugin.vaultFile(target?.filePath) : null);
    if (note?.extension === 'md') {
      try {
        await this.openNote(note, terms, signal);
      } catch (error) {
        if (signal.aborted) return;
        this.reset('无法渲染笔记预览。' + error.message);
      }
      return;
    }
    const office = OFFICE_FORMATS.get(extension);
    const needsConversion = office || (['tif', 'tiff'].includes(extension) ? 'tiff' : '');
    const mime = office ? 'application/pdf' : needsConversion ? 'image/png' : previewType(extension);
    let originalError;
    if (mime && (target?.filePath || result.route)) {
      try {
        if (needsConversion) this.message(office ? '正在生成 Office 版式预览…' : '正在读取 TIFF 预览…');
        let bytes = needsConversion
          ? await this.plugin.convertPreview(result, target, extension, needsConversion, signal)
          : await readPreviewFile(this.plugin, result, target, signal,
            mime === 'image/vnd.adobe.photoshop' ? LOCAL_PSD_LIMIT : PREVIEW_FILE_LIMIT);
        signal.throwIfAborted();
        if (!trustedPreview(bytes, mime)) throw new Error('文件内容与扩展名不符。');
        if (mime === 'image/vnd.adobe.photoshop') {
          this.message('正在读取 PSD 合成图…');
          bytes = await readPsdPreview(this.plugin, bytes, this.viewport.ownerDocument, signal);
        }
        const source = mime === 'application/pdf'
          ? await pdfPreview(this, bytes, result.snippets, terms, signal, !!office)
          : await imagePreview(this, bytes, mime, result.title, hit, terms, signal);
        signal.throwIfAborted();
        await this.start(source);
        return;
      } catch (error) {
        if (signal.aborted) return;
        originalError = error;
        this.renderController?.abort();
        this.source = null;
        this.toolbar.hidden = true;
        this.pager.hidden = true;
      }
    }

    let body = '';
    let pages = [];
    let error = originalError;
    try {
      if (result.file) body = await this.plugin.app.vault.cachedRead(result.file);
      else if (result.route) {
        const response = await this.plugin.request(result.route, { signal });
        pages = documentPages(response);
        body = documentText(response);
      }
    } catch (cause) {
      error ??= cause;
    }
    if (signal.aborted) return;
    const usablePages = pages.some((page) => page.text);
    if (!usablePages && !body && !hit?.text) {
      this.message(error?.message || '暂无可预览的正文，可打开原件查看。');
      return;
    }
    const pageIndex = pages.findIndex((page) => page.number === hit?.page);
    await this.start({
      count: usablePages ? pages.length : 1,
      label: (page) => usablePages ? `${pages[page - 1].number} / ${pages.at(-1).number}` : '',
      initial: usablePages ? Math.max(1, pageIndex + 1) : 1,
      findHits: (usablePages || body) && terms.length ? () => ({
        hits: (usablePages ? pages : [{ text: body }]).flatMap(({ text }, index) =>
          matchRanges(text, terms).map((range) => ({ page: index + 1, range }))),
      }) : null,
      draw: (page, zoom, locate, signal, focus, selected) => {
        const numbered = usablePages ? pages[page - 1] : null;
        const match = numbered ? result.snippets.find((snippet) => snippet.page === numbered.number) : hit;
        const value = numbered ? numbered.text : body;
        this.setStatus((originalError ? '原页预览不可用 · ' : '') + (value ? '正文' : 'Gety 命中片段'));
        const active = previewText(this.viewport, value || match?.text || '', match, terms, !value, !!numbered, zoom, selected?.range);
        if (locate && active) scrollToHit(this.viewport, active.offsetTop);
      },
    });
  }

  async openNote(file, terms, signal) {
    const { app } = this.plugin;
    const markdown = await app.vault.cachedRead(file);
    signal.throwIfAborted();
    this.viewport.empty();
    const rendered = this.viewport.createDiv({ cls: 'markdown-rendered gety-search-preview-markdown' });
    rendered.addEventListener('click', async (event) => {
      const link = event.target.closest('a');
      if (!link) return;
      const internal = link.matches('.internal-link') && link.getAttribute('data-href');
      const href = link.getAttribute('href');
      const target = href?.startsWith('file:') && parseTarget(href);
      if (!internal && !target) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        if (internal) {
          await app.workspace.openLinkText(internal, file.path, event.ctrlKey || event.metaKey);
          if (!signal.aborted) this.plugin.modal.close();
        } else if (await this.plugin.openTarget(target) && !signal.aborted) {
          this.plugin.modal.close();
        }
      } catch (error) {
        new Notice(`打开失败。${error.message}`);
      }
    }, { capture: true, signal });
    const component = this.noteComponent = new Component();
    component.load();
    await MarkdownRenderer.render(app, markdown, rendered, file.path, component);
    signal.throwIfAborted();

    const matches = highlightMarkdown(rendered, terms);
    let active;
    this.setStatus('笔记正文');
    await this.start({
      count: 1,
      initial: 1,
      findHits: terms.length ? () => ({ hits: matches.map((marks) => ({ page: 1, marks })) }) : null,
      draw: (page, zoom, locate, signal, focus, selected) => {
        rendered.style.zoom = zoom;
        if (active !== selected?.marks) {
          active?.forEach((mark) => mark.classList.remove('gety-search-active-hit'));
          active = selected?.marks;
          active?.forEach((mark) => mark.classList.add('gety-search-active-hit'));
        }
        const mark = (active ?? matches[0])?.[0];
        if (locate && mark) {
          const top = mark.getBoundingClientRect().top - this.viewport.getBoundingClientRect().top;
          scrollToHit(this.viewport, this.viewport.scrollTop + top);
        }
      },
    });
  }

  async start(source) {
    this.source = source;
    this.page = source.initial;
    this.zoom = 1;
    this.hits = null;
    this.hitIndex = -1;
    this.incompleteHits = false;
    this.manuallyPaged = false;
    this.toolbar.hidden = false;
    this.hitNavigator.hidden = !source.findHits;
    this.pager.hidden = source.count <= 1;
    const resetLabel = source.fitPage ? '适应页面高度' : '重置缩放';
    this.zoomReset.title = resetLabel;
    this.zoomReset.setAttribute('aria-label', resetLabel);
    await this.paint({ locate: true });
    if (source.findHits && this.source === source) void this.loadHits(source);
  }

  async loadHits(source) {
    const { signal } = this.controller;
    let result;
    try {
      result = await source.findHits();
    } catch {
      result = { hits: [], incomplete: true };
    }
    if (signal.aborted || this.source !== source) return;
    this.hits = result.hits;
    this.incompleteHits = result.incomplete;
    const index = this.manuallyPaged ? this.hits.findIndex((hit) => hit.page === this.page) : 0;
    if (this.hits[index]) this.jumpToHit(index);
    else this.updateHitNavigator();
  }

  hitNeighbor(direction) {
    if (!this.hits?.length) return -1;
    if (this.hitIndex >= 0) return this.hitIndex + direction;
    return direction < 0 ? this.hits.findLastIndex((hit) => hit.page < this.page)
      : this.hits.findIndex((hit) => hit.page > this.page);
  }

  jumpToHit(index) {
    const hit = this.hits?.[index];
    if (!hit) return;
    this.hitIndex = index;
    this.page = hit.page;
    this.repaint({ locate: true });
  }

  updateHitNavigator() {
    const total = this.hits?.length;
    const position = this.hitIndex >= 0 ? this.hitIndex + 1 : total ? '—' : 0;
    const label = total == null ? '…' : `${position} / ${total}${this.incompleteHits ? '+' : ''}`;
    this.hitLabel.setText(label);
    const hint = total == null ? '正在统计文件内命中'
      : this.incompleteHits ? '部分内容无法识别，显示已定位的命中数' : '当前命中序号 / 文件内命中总数';
    this.hitLabel.title = hint;
    this.hitLabel.setAttribute('aria-label', `${hint} ${label}`);
    this.previousHit.disabled = !this.hits?.[this.hitNeighbor(-1)];
    this.nextHit.disabled = !this.hits?.[this.hitNeighbor(1)];
  }

  pageFocus(event) {
    const sheet = this.viewport.querySelector('.gety-search-sheet');
    if (!sheet) return null;
    const bounds = this.viewport.getBoundingClientRect();
    const x = event?.clientX ?? bounds.left + this.viewport.clientWidth / 2;
    const y = event?.clientY ?? bounds.top + this.viewport.clientHeight / 2;
    const page = sheet.getBoundingClientRect();
    return {
      x: x - bounds.left,
      y: y - bounds.top,
      fractionX: Math.min(1, Math.max(0, (x - page.left) / page.width)),
      fractionY: Math.min(1, Math.max(0, (y - page.top) / page.height)),
    };
  }

  pageScale(width, height, zoom) {
    const viewport = this.viewport;
    const style = viewport.ownerDocument.defaultView.getComputedStyle(viewport);
    const availableWidth = viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    let availableHeight = viewport.offsetHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    // The stable vertical gutter gives the thickness of a classic horizontal scrollbar.
    if (availableHeight * width / height > availableWidth) {
      availableHeight -= viewport.offsetWidth - viewport.clientWidth;
    }
    return Math.max(1, availableHeight) / height * zoom;
  }

  showSheet(sheet, focus) {
    this.viewport.replaceChildren(sheet);
    if (!focus) return;
    const bounds = this.viewport.getBoundingClientRect();
    const page = sheet.getBoundingClientRect();
    this.viewport.scrollBy(
      page.left - bounds.left + page.width * focus.fractionX - focus.x,
      page.top - bounds.top + page.height * focus.fractionY - focus.y,
    );
  }

  change(page, zoom, event) {
    if (!this.source) return;
    const nextPage = Math.min(this.source.count, Math.max(1, page));
    const nextZoom = Math.abs(zoom - 1) < 1e-6 ? 1 : Math.min(3, Math.max(0.5, zoom));
    if (nextPage === this.page && nextZoom === this.zoom) return;
    const turning = nextPage !== this.page;
    const ratio = nextZoom / this.zoom;
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = this.viewport;
    const bounds = this.viewport.getBoundingClientRect();
    const x = event ? event.clientX - bounds.left : clientWidth / 2;
    const y = event ? event.clientY - bounds.top : clientHeight / 2;
    const focus = turning ? null : this.source.fitPage ? this.pageFocus(event) : {
      top: (scrollTop + y) * ratio - y,
      left: (scrollLeft + x) * ratio - x,
    };
    this.page = nextPage;
    this.zoom = nextZoom;
    if (turning) {
      this.manuallyPaged = true;
      this.hitIndex = this.hits?.findIndex((hit) => hit.page === nextPage) ?? -1;
    }
    this.repaint({ locate: turning, focus });
  }

  repaint(options) {
    const { signal } = this.controller;
    void this.paint(options).catch((error) => {
      if (!signal.aborted) this.setStatus(error.message);
    });
  }

  async paint({ locate, focus }) {
    this.renderController?.abort();
    this.renderController = new AbortController();
    const { signal } = this.renderController;
    const { page, zoom, source } = this;
    this.updateHitNavigator();
    this.previous.disabled = page <= 1;
    this.next.disabled = page >= source.count;
    this.pageLabel.setText(source.label?.(page) || `${page} / ${source.count}`);
    this.zoomOut.disabled = zoom <= 0.5;
    this.zoomIn.disabled = zoom >= 3;
    this.zoomReset.setText(Math.round(zoom * 100) + '%');
    this.zoomReset.disabled = zoom === 1;
    if (locate) this.viewport.scrollTo(0, 0);
    try {
      await source.draw(page, zoom, locate, signal, focus, this.hits?.[this.hitIndex]);
      if (!signal.aborted && focus && !source.fitPage) this.viewport.scrollTo(focus.left, focus.top);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  showExcerpt(hit, terms) {
    this.excerpt.empty();
    if (!hit?.text) return;
    const ranges = matchRanges(hit.text, terms);
    appendHighlights(this.excerpt, hit.text, ranges.length ? ranges : hit.ranges);
  }
}

function apiEndpoint(baseUrl, route) {
  let url;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error('请输入有效的 Gety Base URL。');
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  if (url.protocol !== 'http:' || !LOOPBACKS.has(url.hostname) || url.username ||
      url.password || url.search || url.hash || !['', '/api/v1'].includes(basePath)) {
    throw new Error('请填写本机 Gety API 地址，例如 http://127.0.0.1:31226/api/v1。');
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  url.pathname = '/api/v1' + route;
  return url;
}

async function getyRequest(baseUrl, token, route, options = {}) {
  const { payload, signal, binary = false } = options;
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const headers = { Authorization: 'Bearer ' + token.trim() };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  const limit = (binary ? 40 : 16) * 1024 * 1024;
  const result = await new Promise((resolve, reject) => {
    const req = http.request(apiEndpoint(baseUrl, route),
      { method: body === undefined ? 'GET' : 'POST', signal, headers }, (res) => {
        const chunks = [];
        let length = 0;
        res.on('data', (chunk) => {
          length += chunk.length;
          if (length > limit) {
            const error = new Error(binary ? '文件超过 40 MB，请打开原件。' : 'Gety 响应过大，请缩小搜索范围。');
            reject(error);
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => reject(new Error('读取 Gety 响应失败。')));
        res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'], bytes: Buffer.concat(chunks) }));
      });
    const timer = setTimeout(() => {
      reject(new Error('Gety 请求超时，请查看 Gety 是否在等待本次授权。'));
      req.destroy();
    }, 60000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => reject(new Error('无法连接 Gety。请确认应用正在运行，并核对插件中的 Base URL。')));
    req.end(body);
  });
  const success = result.status >= 200 && result.status < 300;
  if (binary && success && !result.contentType?.includes('json')) return result.bytes;
  let json;
  try {
    json = JSON.parse(result.bytes.toString('utf8'));
  } catch {
    if (success) throw new Error('Gety 返回了无法识别的响应。');
  }
  if (!success || json?.ok === false || json?.success === false || json?.error) {
    const code = json?.error?.code ?? json?.error?.kind ?? json?.code ?? json?.error;
    const messages = {
      UNAUTHORIZED: 'Gety API 密钥无效或已撤销。请在插件设置中检查所选密钥。',
      REQUEST_VALIDATION_FAILED: 'Gety 拒绝了请求参数。请检查目录和搜索条件。',
      RESOURCE_NOT_FOUND: 'Gety 中找不到该文档或连接器。请重新搜索。',
      QUOTA_EXCEEDED: 'Gety 的 API 用量已达上限。',
      DATA_SHARING_DECLINED: '本次请求未获 Gety 数据共享授权。',
      INTERNAL_ERROR: 'Gety 处理请求时发生内部错误。',
    };
    if (typeof code === 'string' && Object.hasOwn(messages, code)) throw new Error(messages[code]);
    if ([401, 403].includes(result.status)) throw new Error('Gety 拒绝访问，请检查密钥和 Gety 的授权设置。');
    throw new Error('Gety 请求失败（HTTP ' + result.status + '）。');
  }
  if (binary) throw new Error('Gety 返回了文档信息而非原始文件。');
  return json;
}

function responseData(payload) {
  return payload?.data ?? payload?.result ?? payload;
}

function connectorOptions(payload) {
  const value = responseData(payload);
  const connectors = Array.isArray(value) ? value : value?.connectors ?? value?.items;
  if (!Array.isArray(connectors)) throw new Error('无法识别 Gety 返回的来源列表。');
  return [...new Set(connectors.filter((item) => item && item.enabled !== false)
    .map((item) => item.name ?? item.connector_name)
    .filter((name) => typeof name === 'string' && name.trim()))];
}

function documentRoute(entry, records = documentRecords(entry)) {
  const connectorId = records.map((item) => item.connector_id ?? item.connectorId ?? item.connector?.id)
    .find((value) => value != null);
  const docId = records.map((item) => item.doc_id ?? item.docId ?? item.document_id ?? item.documentId)
    .find((value) => value != null) ?? entry.document?.id ?? entry.doc?.id ?? entry.id;
  const ids = [connectorId, docId].map((id) => ['string', 'number'].includes(typeof id) ? String(id) : '');
  if (ids.some((id) => !id.trim() || id === '.' || id === '..')) return '';
  return '/connectors/' + encodeURIComponent(ids[0]) + '/docs/' + encodeURIComponent(ids[1]);
}

function documentText(payload) {
  const result = responseData(payload);
  const doc = result?.document ?? result?.doc ?? result;
  if (typeof doc === 'string') return doc;
  const contents = [doc?.text, doc?.content, doc?.markdown, doc?.plain_text, doc?.extracted_text, doc?.text_content, result?.text, result?.content];
  for (const content of contents) {
    if (typeof content === 'string' && content.trim()) return content;
    if (typeof content?.text === 'string' && content.text.trim()) return content.text;
  }
  const pages = doc?.pages ?? doc?.content?.pages ?? result?.pages;
  if (Array.isArray(pages)) return pages.map((page) => typeof page === 'string' ? page : page?.text ?? page?.content)
    .filter((text) => typeof text === 'string' && text.trim()).join('\n\n');
  return '';
}

function documentPages(payload) {
  const value = responseData(payload);
  const doc = value?.document ?? value?.doc ?? value;
  const pages = doc?.pages ?? doc?.content?.pages ?? value?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.map((page, index) => ({
    number: Number(page?.page_num ?? page?.pageNumber ?? page?.page) || index + 1,
    text: firstText([page, page?.text, page?.content, page?.content?.text]),
  }));
}

async function readPreviewFile(plugin, result, target, signal, limit = PREVIEW_FILE_LIMIT) {
  const filename = target?.filePath;
  if (filename && !filename.startsWith('\\\\')) {
    try {
      const info = await fs.promises.stat(filename);
      if (!info.isFile()) throw new Error('原件不是普通文件。');
      if (info.size > limit) throw new Error('文件超过预览大小上限。');
      const chunks = [];
      let size = 0;
      for await (const chunk of fs.createReadStream(filename, { signal, end: limit })) {
        chunks.push(chunk);
        size += chunk.length;
      }
      if (size > limit) throw new Error('文件超过预览大小上限。');
      return Buffer.concat(chunks, size);
    } catch (error) {
      if (signal.aborted || !result.route || error.message === '文件超过预览大小上限。') throw error;
    }
  }
  if (!result.route) throw new Error('原件暂时无法读取。');
  return plugin.request(result.route + '/file', { signal, binary: true });
}

function previewType(extension) {
  switch (extension) {
    case 'pdf': return 'application/pdf';
    case 'png': return 'image/png';
    case 'jpg': case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'bmp': return 'image/bmp';
    case 'avif': return 'image/avif';
    case 'ico': return 'image/x-icon';
    case 'psd': case 'psb': return 'image/vnd.adobe.photoshop';
    default: return '';
  }
}

function trustedPreview(bytes, type) {
  switch (type) {
    case 'application/pdf': return bytes.subarray(0, 5).toString() === '%PDF-';
    case 'image/png': return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString());
    case 'image/webp': return bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
    case 'image/bmp': return bytes.subarray(0, 2).toString() === 'BM';
    case 'image/avif': return bytes.subarray(4, 8).toString() === 'ftyp' &&
      /avi[fs]/.test(bytes.subarray(8, 64).toString('latin1'));
    case 'image/x-icon': return bytes.subarray(0, 4).toString('hex') === '00000100';
    case 'image/vnd.adobe.photoshop': return bytes.subarray(0, 4).toString() === '8BPS';
    default: return false;
  }
}

function previewNameMatches(query) {
  // Gety handles advanced search expressions and connector filtering.
  const terms = /(?:^|\s)[@-]|\b(?:AND|OR|NOT)\b/.test(query) ? [] : queryTerms(query).map((term) => compactText(term));
  if (!terms.length) return null;
  return (filename) => {
    const extension = path.extname(filename).slice(1).toLowerCase();
    if (!previewType(extension) && !OFFICE_FORMATS.has(extension) && !['tif', 'tiff'].includes(extension)) return false;
    const name = compactText(filename);
    return terms.every((term) => name.includes(term));
  };
}

async function scanPreviewNames(folders, query, signal) {
  const matchesName = previewNameMatches(query);
  if (!matchesName) return { matches: [], truncated: false };
  const pending = folders.filter((folder) => !folder.startsWith('\\\\'));
  const matches = [];
  let visited = 0;
  const deadline = Date.now() + 1400;
  while (pending.length) {
    signal.throwIfAborted();
    if (Date.now() > deadline || visited >= 5000 || matches.length >= RESULT_LIMIT) return { matches, truncated: true };
    const directory = pending.pop();
    let entries;
    try { entries = await fs.promises.opendir(directory); } catch { continue; }
    for await (const item of entries) {
      signal.throwIfAborted();
      if (++visited > 5000 || Date.now() > deadline || matches.length >= RESULT_LIMIT) return { matches, truncated: true };
      const filename = path.join(directory, item.name);
      if (item.isDirectory() && !item.name.startsWith('.')) pending.push(filename);
      if (item.isFile() && matchesName(item.name)) {
        const updated = (await fs.promises.stat(filename).catch(() => null))?.mtimeMs ?? 0;
        matches.push({ title: item.name, location: filename, updated, snippets: [] });
      }
    }
  }
  return { matches, truncated: false };
}

const WINDOWS_POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

async function renderOnWindows(plugin, result, target, extension, format, signal) {
  signal.throwIfAborted();
  if (process.platform !== 'win32') throw new Error('此文件的版式预览需要 Windows。');
  const script = await fs.promises.readFile(plugin.asset('preview-office.ps1'), { encoding: 'utf8', signal });
  const command = Buffer.from(script, 'utf16le').toString('base64');
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gety-office-preview-'));
  const source = path.join(directory, 'original.' + extension);
  const output = path.join(directory, format === 'tiff' ? 'preview.png' : 'preview.pdf');
  try {
    let copied = false;
    if (target?.filePath && !target.filePath.startsWith('\\\\')) {
      let info;
      try { info = await fs.promises.stat(target.filePath); } catch {}
      if (info?.isFile()) {
        if (info.size > LOCAL_OFFICE_LIMIT) throw new Error('文件超过 512 MB。');
        try {
          await fs.promises.copyFile(target.filePath, source);
          copied = true;
        } catch (error) {
          if (!result.route) throw error;
        }
      }
    }
    if (!copied) {
      if (!result.route) throw new Error('原件暂时无法读取。');
      const data = await plugin.request(result.route + '/file', { signal, binary: true });
      await fs.promises.writeFile(source, data, { signal });
      await fs.promises.writeFile(source + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n', { signal });
    }
    signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      // Let Office close the temporary document even when the user selects a different result.
      const child = spawn(WINDOWS_POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
        windowsHide: true, stdio: 'ignore',
        env: { ...process.env, GETY_PREVIEW_SOURCE: source, GETY_PREVIEW_OUTPUT: output, GETY_PREVIEW_FORMAT: format },
      });
      const timeout = setTimeout(() => child.kill(), 90000);
      child.once('error', reject);
      child.once('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(new Error(format === 'tiff' ? '无法读取此 TIFF 文件。' : 'Microsoft Office 未能生成版式预览。'));
      });
    });
    signal.throwIfAborted();
    const info = await fs.promises.stat(output);
    if (info.size > 128 * 1024 * 1024) throw new Error('生成的预览超过 128 MB。');
    return await fs.promises.readFile(output, { signal });
  } finally {
    await Promise.allSettled([fs.promises.unlink(source), fs.promises.unlink(output)]);
    await fs.promises.rmdir(directory).catch(() => {});
  }
}

async function readPsdPreview(plugin, bytes, document, signal) {
  const scripts = await Promise.all(['vendor/ag-psd.js', 'preview-psd.js'].map((asset) =>
    fs.promises.readFile(plugin.asset(asset), { signal })));
  signal.throwIfAborted();
  const window = document.defaultView;
  const input = Uint8Array.from(bytes);
  const workerUrl = window.URL.createObjectURL(new Blob([scripts[0], '\n', scripts[1]], { type: 'text/javascript' }));
  let decoded;
  try {
    decoded = await new Promise((resolve, reject) => {
      const worker = new window.Worker(workerUrl);
      const finish = (error, data) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        worker.terminate();
        if (error) reject(error);
        else resolve(data);
      };
      const abort = () => finish(signal.reason);
      const timeout = setTimeout(() => finish(new Error('PSD 合成图读取超时。')), 25000);
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = () => finish(new Error('PSD 解码模块无法启动。'));
      worker.onmessageerror = () => finish(new Error('无法读取 PSD 预览结果。'));
      worker.onmessage = ({ data }) => finish(data.error ? new Error(data.error) : null, data);
      try { worker.postMessage(input, [input.buffer]); } catch (error) { finish(error); }
    });
  } finally {
    window.URL.revokeObjectURL(workerUrl);
  }
  if (decoded.thumbnail) return new Blob([decoded.thumbnail], { type: 'image/jpeg' });
  const canvas = document.createElement('canvas');
  canvas.width = decoded.width;
  canvas.height = decoded.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法绘制 PSD 合成图。');
  context.putImageData(new window.ImageData(decoded.data, decoded.width, decoded.height), 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('无法生成 PSD 预览图。');
  return blob;
}

function normalizeResults(payload) {
  const result = responseData(payload);
  const entries = Array.isArray(result) ? result : result?.results ?? result?.hits ?? result?.documents ?? result?.items;
  if (!Array.isArray(entries)) throw new Error('此 Gety 版本的搜索响应格式无法识别。');

  return entries.filter((entry) => entry && typeof entry === 'object').map((entry) => {
    const records = documentRecords(entry);
    const locations = records.flatMap((item) => [
      item.doc_link?.data, item.docLink?.data,
      item.file_path, item.filePath, item.local_path, item.localPath,
      item.absolute_path, item.absolutePath, item.path,
      item.source_url, item.sourceUrl, item.web_url, item.webUrl, item.url, item.uri,
      item.location, item.location?.path, item.location?.url, item.link,
    ]);
    const targets = locations.map((value) => ({ value, target: parseTarget(value) })).filter((item) => item.target);
    const { value: location = '', target } = targets.find((item) => item.target.filePath) ?? targets[0] ?? {};
    const explicitTitle = firstText(records.flatMap((item) => [
      item.title?.text, item.title, item.doc_title, item.docTitle, item.document_title, item.documentTitle,
      item.display_title, item.displayTitle,
    ]));
    const filename = firstText(records.flatMap((item) => [
      item.file_name, item.fileName, item.filename, item.name,
    ]));
    const title = explicitTitle || filename || (target?.filePath ? path.basename(target.filePath) : '');
    const snippets = [];
    for (const item of records) {
      for (const value of [item.snippets, item.snippet, item.excerpts, item.fragments, item.matches]) {
        const parts = Array.isArray(value) ? value : [value];
        for (const part of parts) {
          const marked = part?.highlighted_text ?? part?.highlightedText;
          const text = [marked?.text, part, part?.text, part?.snippet, part?.content, part?.highlight, part?.excerpt]
            .find((value) => typeof value === 'string' && value.trim());
          const page = part?.page_num ?? part?.pageNum ?? part?.page;
          if (text && !snippets.some((item) => item.text === text && item.page === page)) {
            snippets.push({
              text, page: Number.isInteger(page) && page >= 0 ? Math.max(1, page) : null,
              offset: part?.utf16_chars_offset ?? part?.offset, ranges: getyRanges(marked?.highlights, text.length),
            });
          }
          if (snippets.length === 3) break;
        }
        if (snippets.length === 3) break;
      }
      if (snippets.length === 3) break;
    }
    const date = entry.update_time ?? entry.updateTime;
    const updated = typeof date === 'number' ? date : Date.parse(date) || 0;
    return { title: title || 'Gety 文档', location, snippets, updated, route: documentRoute(entry, records) };
  });
}

function firstText(values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? '';
}

function documentRecords(entry) {
  const records = [entry];
  const wrappers = [
    'document', 'doc', 'metadata', 'meta', 'meta_info', 'metaInfo', 'file', 'file_info', 'fileInfo', 'item',
    'doc_info', 'docInfo', 'document_info', 'documentInfo', 'resource', 'record',
    'doc_ref', 'docRef', 'reference', 'ref', 'data',
  ];
  for (let index = 0; index < records.length && index < 24; index++) {
    for (const key of wrappers) {
      const child = records[index][key];
      if (child && typeof child === 'object' && !Array.isArray(child) && !records.includes(child)) records.push(child);
    }
  }
  return records;
}

function parseTarget(location) {
  if (typeof location !== 'string' || !location) return null;
  try {
    if (path.isAbsolute(location)) return { filePath: location, url: pathToFileURL(location).href };
    const url = new URL(location);
    if (url.protocol === 'file:') {
      // Obsidian on Windows can write the original path with percent-encoded separators.
      if (path.sep === '\\') url.pathname = url.pathname.replace(/%5c/gi, '/');
      return { filePath: path.normalize(fileURLToPath(url)), url: url.href };
    }
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
      return { filePath: '', url: url.href };
    }
  } catch {
    return null;
  }
  return null;
}

function markdownLink(title, url) {
  const label = title.replace(/[\r\n]+/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `[${label}](<${url}>)`;
}

function localFileKey(location) {
  const file = parseTarget(location)?.filePath;
  if (!file) return '';
  const normalized = path.normalize(file);
  return path.sep === '\\' ? normalized.toLowerCase() : normalized;
}

function insideFolder(folder, file) {
  const relative = path.relative(localFileKey(folder), file);
  return !!relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

function linkedLocalFiles(markdown) {
  const files = new Set();
  const destinations = /<(file:\/\/[^>\r\n]+)>|(?:\]\(\s*|^\s*\[[^\]\r\n]+\]:\s*|\bhref=["'])(file:\/\/[^\s<>"']+)/gim;
  for (const match of markdown.matchAll(destinations)) {
    let url = match[1] ?? match[2];
    if (!match[1]) {
      let balance = 0;
      for (let index = 0; index < url.length; index++) {
        if (url[index] === '(') balance++;
        if (url[index] === ')' && --balance < 0) {
          url = url.slice(0, index);
          break;
        }
      }
    }
    const file = parseTarget(url)?.filePath;
    if (file) files.add(file);
  }
  return files;
}

async function mapInBatches(items, size, signal, callback) {
  const results = [];
  for (let index = 0; index < items.length && !signal.aborted; index += size) {
    results.push(...await Promise.allSettled(items.slice(index, index + size).map(callback)));
  }
  return results;
}

async function readVault(vault, root, query, signal) {
  const attachments = new Map();
  const linkedPaths = new Set();
  const noteMatches = [];
  const matchesName = previewNameMatches(query);
  const names = new Map();
  const addName = (location, updated) => {
    const title = path.basename(location);
    if (matchesName?.(title)) names.set(localFileKey(location), { title, location, updated, snippets: [] });
  };
  if (matchesName) for (const file of vault.getFiles()) addName(path.join(root, file.path), file.stat?.mtime ?? 0);
  const terms = queryTerms(query);
  const reads = await mapInBatches(vault.getMarkdownFiles(), 12, signal, async (file) => {
    const markdown = await vault.cachedRead(file);
    for (const link of linkedLocalFiles(markdown)) {
      addName(link, 0);
      const key = localFileKey(link);
      if (insideFolder(root, key) || linkedPaths.has(key)) continue;
      const folder = path.dirname(link);
      if (!attachments.has(folder)) attachments.set(folder, []);
      attachments.get(folder).push(key);
      linkedPaths.add(key);
    }
    const note = noteMatch(file, root, markdown, terms);
    if (note) noteMatches.push(note);
  });
  return {
    attachments, linkedPaths, noteMatches, nameMatches: [...names.values()],
    failedReads: reads.filter((item) => item.status === 'rejected').length,
  };
}

function noteMatch(file, root, markdown, terms) {
  const anchor = closestLiteral(markdown, terms, 0);
  if (anchor < 0 && closestLiteral(file.basename, terms, 0) < 0) return null;
  const start = Math.max(0, anchor - 70);
  return {
    title: file.basename, location: path.join(root, file.path), file, route: '',
    updated: file.stat?.mtime || 0,
    snippets: anchor < 0 ? [] : [{ text: markdown.slice(start, anchor + 135), offset: start, page: null, ranges: [] }],
  };
}

async function searchNotes(plugin, payload, signal) {
  const { vault, metadataCache } = plugin.app;
  const root = plugin.vaultPath();
  const terms = queryTerms(payload.query);
  const matchesName = (name) => closestLiteral(name, terms, 0) >= 0;
  const reads = await mapInBatches(vault.getMarkdownFiles(), 12, signal, async (file) => {
    const cache = metadataCache.getFileCache(file);
    const references = new Map();
    const addReference = (filename, updated = 0) => {
      const title = path.basename(filename);
      if (!matchesName(title)) return;
      references.set(localFileKey(filename), {
        title, location: filename, updated, kind: 'reference', notePath: file.path, snippets: [],
      });
    };
    for (const link of [...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? [])]) {
      const target = metadataCache.getFirstLinkpathDest(getLinkpath(link.link), file.path);
      if (target instanceof TFile && target.extension !== 'md') {
        addReference(path.join(root, target.path), target.stat?.mtime);
      }
    }
    try {
      const markdown = await vault.cachedRead(file);
      for (const filename of linkedLocalFiles(markdown)) addReference(filename);
      return { references, note: noteMatch(file, root, markdown, terms) };
    } catch {
      return { references, note: noteMatch(file, root, '', terms), failed: true };
    }
  });
  const references = new Map();
  const notes = [];
  for (const { value } of reads) {
    if (!value) continue;
    if (value.note) notes.push(value.note);
    for (const [key, reference] of value.references) {
      if (!references.has(key)) references.set(key, reference);
    }
  }
  const folders = vault.getAllLoadedFiles().filter((item) => item instanceof TFolder && item.path !== '/' && matchesName(item.name));
  const matches = [...notes, ...folders.map((folder) => ({
    title: folder.name, location: path.join(root, folder.path), kind: 'folder', updated: 0, snippets: [],
  })), ...references.values()];
  if (payload.sort_by === 'update_time') matches.sort((a, b) => b.updated - a.updated);
  const failures = reads.filter((item) => item.status === 'rejected' || item.value?.failed).length;
  return { matches, warning: failures ? '有 ' + failures + ' 篇笔记暂时无法读取。' : '' };
}

function mergeResults(remote, notes) {
  const results = new Map();
  for (const result of [...remote, ...notes]) {
    const key = localFileKey(result.location) || result.location || result.route || result.title;
    const existing = results.get(key);
    if (!existing) results.set(key, result);
    else if (result.file) results.set(key, { ...existing, file: result.file, updated: existing.updated || result.updated });
  }
  return [...results.values()];
}

function isTruncated(response, results, requested) {
  const total = responseData(response)?.total;
  return typeof total === 'number' ? total > results.length : results.length >= requested;
}

function queryTerms(query) {
  const terms = [];
  for (const match of query.matchAll(/"([^"]+)"|([^\s"]+)/g)) {
    const value = match[1] ?? match[2];
    if (value.trim() && !/^(?:AND|OR|NOT)$/i.test(value) && !/^[-@]/.test(value)) terms.push(value);
  }
  return [...new Set(terms)];
}

function compactText(text, positions) {
  let compact = '';
  for (let offset = 0; offset < text.length;) {
    const original = String.fromCodePoint(text.codePointAt(offset));
    const part = original.normalize('NFKC').toLowerCase().replace(/[\s\u00ad\u200b\u200d\ufeff]/g, '');
    compact += part;
    if (positions) {
      for (let i = 0; i < part.length; i++) positions.push({ start: offset, end: offset + original.length });
    }
    offset += original.length;
  }
  return compact;
}

function joinRanges(ranges) {
  const merged = [];
  for (const range of ranges.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = merged[merged.length - 1];
    if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ start: range.start, end: range.end });
  }
  return merged;
}

function matchRanges(text, terms) {
  const positions = [];
  const compact = compactText(text, positions);
  const ranges = [];
  for (const term of terms) {
    const needle = compactText(term);
    if (!needle) continue;
    for (let at = compact.indexOf(needle); at >= 0; at = compact.indexOf(needle, at + needle.length)) {
      ranges.push({ start: positions[at].start, end: positions[at + needle.length - 1].end });
    }
  }
  return joinRanges(ranges);
}

function closestLiteral(text, terms, anchor) {
  const haystack = text.toLowerCase();
  let closest = -1;
  for (const term of terms) {
    if (!term) continue;
    const needle = term.toLowerCase();
    const matches = [haystack.lastIndexOf(needle, anchor), haystack.indexOf(needle, anchor)];
    for (const match of matches) {
      if (match >= 0 && (closest < 0 || Math.abs(match - anchor) < Math.abs(closest - anchor))) closest = match;
    }
  }
  return closest;
}

function getyRanges(data, length) {
  if (!Array.isArray(data)) return [];
  const pairs = Number.isInteger(data[0]) ? [data] : data;
  return joinRanges(pairs.map((part) => {
    const start = part?.start ?? part?.offset ?? part?.[0];
    const count = part?.length ?? part?.len;
    const end = part?.end ?? (Number.isInteger(count) ? start + count : part?.[1]);
    return { start, end };
  }).filter(({ start, end }) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= length));
}

function appendHighlights(el, text, ranges) {
  let cursor = 0;
  let firstMark;
  for (const { start, end } of ranges) {
    el.appendText(text.slice(cursor, start));
    const mark = el.createEl('mark', { text: text.slice(start, end) });
    firstMark ??= mark;
    cursor = end;
  }
  el.appendText(text.slice(cursor));
  return firstMark;
}

function highlightMarkdown(rendered, terms) {
  if (!terms.length) return [];
  const document = rendered.ownerDocument;
  const walker = document.createTreeWalker(rendered, document.defaultView.NodeFilter.SHOW_TEXT);
  const blocks = 'h1,h2,h3,h4,h5,h6,p,li,dt,dd,th,td,pre,blockquote,div,summary';
  const ignored = 'button,script,style,svg,textarea,[hidden],.footnote-backref';
  const groups = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!node.length || parent.closest(ignored)) continue;
    const block = parent.closest(blocks);
    let group = groups.at(-1);
    if (group?.block !== block) {
      group = { block, text: '', nodes: [] };
      groups.push(group);
    }
    group.nodes.push({ node, start: group.text.length });
    group.text += node.data;
  }

  return groups.flatMap(({ text, nodes }) => {
    let index = nodes.length - 1;
    // Work from right to left so splitting a text node preserves earlier offsets.
    return matchRanges(text, terms).reverse().map(({ start, end }) => {
      const marks = [];
      while (nodes[index].start >= end) index--;
      for (let i = index; i >= 0; i--) {
        const { node, start: offset } = nodes[i];
        const from = Math.max(0, start - offset);
        const to = Math.min(node.length, end - offset);
        if (from < to) {
          if (to < node.length) node.splitText(to);
          const matched = from ? node.splitText(from) : node;
          const mark = document.createElement('mark');
          mark.className = 'gety-search-markdown-hit';
          matched.replaceWith(mark);
          mark.append(matched);
          marks.push(mark);
        }
        if (start >= offset) break;
      }
      return marks.reverse();
    }).reverse();
  });
}

function previewText(panel, text, hit, terms, fallback, usingPage, zoom, selected) {
  panel.empty();
  if (!text) return panel.createDiv({ cls: 'gety-search-preview-message', text: '本页暂无可显示的文字。' });
  const reported = !fallback && !usingPage && Number.isInteger(hit?.offset) && hit.offset >= 0 && hit.offset < text.length
    ? hit.offset : 0;
  const snippetAt = hit?.text ? closestLiteral(text, [hit.text], reported) : -1;
  const anchor = selected?.start ?? snapshotOffset(text, terms, snippetAt >= 0 ? snippetAt : reported);
  const start = text.length > 30000 ? Math.max(0, anchor - 2800) : 0;
  const end = text.length > 30000 ? Math.min(text.length, Math.max(anchor + 5200, selected?.end ?? 0)) : text.length;
  const body = text.slice(start, end);
  const ranges = matchRanges(body, terms);
  const exact = ranges.length > 0;
  if (!exact && hit?.text) {
    const matched = snippetAt >= start && snippetAt < end ? snippetAt - start : fallback ? 0 : -1;
    if (matched >= 0) {
      const gety = hit.ranges.length ? hit.ranges : [{ start: 0, end: hit.text.length }];
      for (const range of gety) {
        if (matched + range.end <= body.length) ranges.push({ start: matched + range.start, end: matched + range.end });
      }
    }
  }
  const pre = panel.createEl('pre', { cls: 'gety-search-preview-text' });
  pre.style.fontSize = 14 * zoom + 'px';
  const first = appendHighlights(pre, body, ranges);
  const active = exact
    ? [...(pre.querySelectorAll?.('mark') ?? [])][ranges.reduce((best, range, i) =>
      Math.abs(range.start + start - anchor) < Math.abs(ranges[best].start + start - anchor) ? i : best, 0)]
    : first;
  if (selected) active?.classList.add('gety-search-active-hit');
  return active ?? first;
}

function snapshotOffset(text, terms, origin) {
  const nearbyStart = Math.max(0, origin - 450);
  const nearby = matchRanges(text.slice(nearbyStart, origin + 1000), terms);
  if (nearby.length) return nearbyStart + nearby.reduce((best, hit) =>
    Math.abs(hit.start + nearbyStart - origin) < Math.abs(best.start + nearbyStart - origin) ? hit : best).start;
  const exact = closestLiteral(text, terms, origin);
  return exact >= 0 ? exact : origin;
}

async function pdfPreview(view, bytes, snippets, terms, signal, converted = false) {
  const pdfjs = await loadPdfJs();
  signal.throwIfAborted();
  const assets = new URL('/lib/pdfjs/', view.viewport.ownerDocument.baseURI).href;
  const task = pdfjs.getDocument({
    data: Uint8Array.from(bytes),
    isEvalSupported: false,
    enableXfa: false,
    cMapUrl: assets + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: assets + 'standard_fonts/',
    wasmUrl: assets + 'wasm/',
  });
  const destroy = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener('abort', destroy, { once: true });
  try {
    const doc = await task.promise;
    const hit = snippets[0];
    let initial = snippets.find((item) => item.page >= 1 && item.page <= doc.numPages)?.page;
    const textCache = new Map();
    const ocrCache = new Map();
    const layoutFor = async (page) => {
      if (textCache.has(page.pageNumber)) return textCache.get(page.pageNumber);
      const content = await page.getTextContent().catch(() => null);
      const layout = pdfTextLayout(content ?? { items: [] });
      if (textCache.size >= 8) textCache.delete(textCache.keys().next().value);
      textCache.set(page.pageNumber, layout);
      return layout;
    };
    const snippetFor = (number) => snippets.find((snippet) => snippet.page === number) ??
      (number === initial && !hit?.page ? hit : null);
    const ocrFor = (page) => {
      if (!ocrCache.has(page.pageNumber)) {
        const task = recognizePdfPage(view, page, terms, signal).then((layout) => {
          if (!layout) return { layout: null, available: false };
          const ranges = previewMatches(layout.text, terms, snippetFor(page.pageNumber));
          if (!ranges.length) return { layout: null, available: true };
          layout.words = layout.words.filter((word) => ranges.some((range) => word.start < range.end && word.end > range.start));
          return { layout, available: true };
        });
        ocrCache.set(page.pageNumber, task);
      }
      return ocrCache.get(page.pageNumber);
    };
    const verifyOfficePage = converted && initial && hit &&
      !previewMatches((await layoutFor(await doc.getPage(initial))).text, terms, hit).length;
    if ((!initial || verifyOfficePage) && hit) {
      for (let number = 1; number <= Math.min(doc.numPages, 30); number++) {
        signal.throwIfAborted();
        const layout = await layoutFor(await doc.getPage(number));
        if (previewMatches(layout.text, terms, hit).length) {
          initial = number;
          break;
        }
      }
    }
    initial ||= 1;
    return {
      initial,
      count: doc.numPages,
      fitPage: true,
      findHits: terms.length ? async () => {
        const hits = [];
        let incomplete = false;
        for (let number = 1; number <= doc.numPages; number++) {
          signal.throwIfAborted();
          try {
            const page = await doc.getPage(number);
            const layout = await layoutFor(page);
            let ranges = matchRanges(layout.text, terms);
            let ocr = false;
            if (!ranges.length && (!layout.text.trim() || snippetFor(number))) {
              const recognized = await ocrFor(page);
              incomplete ||= !recognized.available;
              ranges = recognized.layout ? matchRanges(recognized.layout.text, terms) : [];
              ocr = true;
            }
            for (const range of ranges) hits.push({ page: number, range, ocr });
          } catch {
            signal.throwIfAborted();
            incomplete = true;
          }
        }
        return { hits, incomplete };
      } : null,
      async draw(number, zoom, locate, renderSignal, focus, selected) {
        const page = await doc.getPage(number);
        const layout = await layoutFor(page);
        renderSignal.throwIfAborted();
        const match = snippetFor(number);
        const ranges = selected?.ocr ? [] : previewMatches(layout.text, terms, match);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: view.pageScale(base.width, base.height, zoom) });
        const deviceScale = view.viewport.ownerDocument.defaultView?.devicePixelRatio || 1;
        const ratio = Math.min(3200 / Math.max(viewport.width, viewport.height),
          Math.max(Math.min(deviceScale, 2), 1800 / Math.max(viewport.width, viewport.height)));
        const sheet = makePreviewSheet(view.viewport, viewport.width, viewport.height);
        const canvas = sheet.createEl('canvas');
        const context = await renderPdfPage(page, canvas, viewport, ratio, renderSignal);
        const point = paintPdfMatches(context, pdfjs, viewport, ratio, layout, ranges, selected?.range);
        view.showSheet(sheet, focus);
        if (point) {
          view.excerpt.empty();
          if (locate) scrollToPageHit(view.viewport, sheet, point, selected);
          view.setStatus('已在原页标出命中');
          return;
        }
        view.showExcerpt(match, terms);
        if ((selected?.ocr || match || !layout.text.trim()) && terms.length) {
          view.setStatus('正在识别本页文字…');
          const { layout: ocr } = await ocrFor(page);
          renderSignal.throwIfAborted();
          const found = paintOcrMatches(sheet, ocr, terms, match, selected?.range, viewport.width, viewport.height);
          if (found) {
            view.excerpt.empty();
            if (locate) scrollToPageHit(view.viewport, sheet, found, selected);
            view.setStatus('已在原页标出 OCR 命中');
            return;
          }
        }
        view.setStatus(match?.text ? '原页未定位 · 下方显示 Gety 命中片段' : '');
      },
    };
  } catch (error) {
    if (!signal.aborted) {
      signal.removeEventListener('abort', destroy);
      destroy();
    }
    throw error;
  }
}

async function renderPdfPage(page, canvas, viewport, ratio, signal) {
  signal.throwIfAborted();
  canvas.width = Math.ceil(viewport.width * ratio);
  canvas.height = Math.ceil(viewport.height * ratio);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建 PDF 预览。');
  const render = page.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
  const cancel = () => render.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await render.promise;
    signal.throwIfAborted();
    return context;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function recognizePdfPage(view, page, terms, signal) {
  if (process.platform !== 'win32' || !view.plugin.vaultPath()) return null;
  const canvas = view.viewport.ownerDocument.createElement('canvas');
  try {
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 2200 / Math.max(base.width, base.height) });
    await renderPdfPage(page, canvas, viewport, 1, signal);
    return await recognizePreview(view.plugin, canvas, canvas.width, canvas.height, terms, signal);
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function imagePreview(view, bytes, mime, title, hit, terms, signal) {
  const url = URL.createObjectURL(bytes instanceof Blob ? bytes : new Blob([bytes], { type: mime }));
  signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
  const image = view.viewport.ownerDocument.createElement('img');
  image.src = url;
  image.alt = title;
  await image.decode();
  let recognition;
  const recognize = () => (recognition ??= recognizePreview(view.plugin, image,
    image.naturalWidth, image.naturalHeight, terms, signal));
  return {
    initial: 1,
    count: 1,
    fitPage: true,
    findHits: terms.length ? async () => {
      const layout = await recognize();
      return {
        hits: layout ? matchRanges(layout.text, terms).map((range) => ({ page: 1, range })) : [],
        incomplete: !layout,
      };
    } : null,
    async draw(page, zoom, locate, renderSignal, focus, selected) {
      const scale = view.pageScale(image.naturalWidth, image.naturalHeight, zoom);
      const width = image.naturalWidth * scale;
      const height = image.naturalHeight * scale;
      const sheet = makePreviewSheet(view.viewport, width, height);
      sheet.append(image);
      view.showSheet(sheet, focus);
      view.showExcerpt(hit, terms);
      if (!recognition && terms.length) {
        view.setStatus('正在识别图片文字…');
      }
      const ocr = terms.length ? await recognize() : null;
      renderSignal.throwIfAborted();
      const found = paintOcrMatches(sheet, ocr, terms, hit, selected?.range, width, height);
      if (found) {
        view.excerpt.empty();
        if (locate) scrollToPageHit(view.viewport, sheet, found, selected);
      }
      view.setStatus(found ? '已在图片上标出 OCR 命中'
        : hit?.text ? '图片上未定位 · 下方显示 Gety 命中片段' : '');
    },
  };
}

function makePreviewSheet(viewport, width, height) {
  const sheet = viewport.ownerDocument.createElement('div');
  sheet.className = 'gety-search-sheet';
  sheet.style.width = width + 'px';
  sheet.style.height = height + 'px';
  return sheet;
}

function scrollToHit(viewport, y) {
  viewport.scrollTop = Math.max(0, y - viewport.clientHeight * 0.36);
}

function scrollToPageHit(viewport, sheet, point, selected) {
  if (selected) viewport.scrollLeft = Math.max(0, sheet.offsetLeft + point.x - viewport.clientWidth / 2);
  scrollToHit(viewport, sheet.offsetTop + point.y);
}

function previewMatches(text, terms, snippet) {
  const ranges = matchRanges(text, terms);
  if (ranges.length || !snippet?.text) return ranges;
  const marked = snippet.ranges.map(({ start, end }) => snippet.text.slice(start, end)).filter((part) => part.trim());
  return matchRanges(text, marked.length ? marked : [snippet.text]);
}

async function recognizePreview(plugin, image, width, height, terms, signal) {
  if (process.platform !== 'win32' || !plugin.vaultPath()) return null;
  const scale = Math.min(1, 2400 / Math.max(width, height));
  const canvas = image.ownerDocument.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob || signal.aborted) return null;
  const bytes = Buffer.from(await blob.arrayBuffer());
  const script = plugin.asset('preview-ocr.ps1');
  const source = await fs.promises.readFile(script, { encoding: 'utf8', signal }).catch(() => '');
  if (!source || signal.aborted) return null;
  const command = Buffer.from(source, 'utf16le').toString('base64');
  const language = terms.some((term) => /\p{Script=Han}/u.test(term)) ? 'zh-Hans-CN' : 'en-US';
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const child = spawn(WINDOWS_POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
      env: { ...process.env, GETY_SEARCH_OCR_LANGUAGE: language },
      windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks = [];
    const timeout = setTimeout(() => child.kill(), 15000);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0 || signal.aborted) return resolve(null);
      try {
        const lines = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        let text = '';
        const words = [];
        for (const line of lines) {
          for (const word of line.words) {
            const start = text.length;
            text += word.text;
            words.push({ ...word, start, end: text.length });
            text += ' ';
          }
          text += '\n';
        }
        resolve({ text, words, width: canvas.width, height: canvas.height });
      } catch {
        resolve(null);
      }
    });
    child.stdin.end(bytes);
  });
}

function paintOcrMatches(sheet, layout, terms, hit, selected, width, height) {
  if (!layout) return;
  const ranges = previewMatches(layout.text, terms, hit);
  let first, active;
  for (const word of layout.words) {
    for (const range of ranges) {
      const from = Math.max(word.start, range.start);
      const to = Math.min(word.end, range.end);
      if (from >= to) continue;
      const length = word.end - word.start;
      const mark = sheet.createDiv({ cls: 'gety-search-ocr-mark', attr: { 'aria-hidden': 'true' } });
      const x = word.x + word.width * (from - word.start) / length;
      const matchedWidth = word.width * (to - from) / length;
      mark.style.left = (100 * x / layout.width) + '%';
      mark.style.top = (100 * word.y / layout.height) + '%';
      mark.style.width = (100 * matchedWidth / layout.width) + '%';
      mark.style.height = (100 * word.height / layout.height) + '%';
      const point = { x: (x + matchedWidth / 2) * width / layout.width, y: word.y * height / layout.height };
      first ??= point;
      if (range.start === selected?.start && range.end === selected.end) {
        mark.classList.add('gety-search-active-hit');
        active ??= point;
      }
    }
  }
  return active ?? first;
}

function pdfTextLayout(content) {
  let text = '';
  const segments = [];
  for (const item of content.items) {
    if (typeof item.str !== 'string' || !item.str) continue;
    const start = text.length;
    text += item.str;
    segments.push({ item, start, end: text.length });
    text += item.hasEOL ? '\n' : ' ';
  }
  return { text, segments, styles: content.styles ?? {} };
}

function paintPdfMatches(context, pdfjs, viewport, ratio, layout, ranges, selected) {
  let first, active;
  context.save();
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.globalCompositeOperation = 'multiply';
  for (const { item, start, end } of layout.segments) {
    if (!Array.isArray(item.transform) || !item.width) continue;
    const overlaps = ranges.filter((range) => range.start < end && range.end > start);
    if (!overlaps.length) continue;
    const t = pdfjs.Util.transform(viewport.transform, item.transform);
    const height = Math.hypot(t[2], t[3]);
    const ascent = layout.styles[item.fontName]?.ascent || 0.85;
    const width = item.width * viewport.scale;
    if (!(height > 0 && width > 0)) continue;
    const angle = Math.atan2(t[1], t[0]);
    context.save();
    context.translate(t[4], t[5]);
    context.rotate(angle);
    for (const range of overlaps) {
      const from = (Math.max(start, range.start) - start) / item.str.length;
      const to = (Math.min(end, range.end) - start) / item.str.length;
      const left = item.dir === 'rtl' ? 1 - to : from;
      const matchedWidth = width * (to - from);
      const selectedRange = range.start === selected?.start && range.end === selected.end;
      context.fillStyle = selectedRange ? 'rgba(255, 139, 22, 0.75)' : 'rgba(252, 205, 53, 0.48)';
      context.fillRect(width * left, -height * ascent, matchedWidth, height);
      const x = width * left + matchedWidth / 2;
      const y = -height * ascent;
      const point = {
        x: t[4] + Math.cos(angle) * x - Math.sin(angle) * y,
        y: t[5] + Math.sin(angle) * x + Math.cos(angle) * y,
      };
      first ??= point;
      if (selectedRange) active ??= point;
    }
    context.restore();
  }
  context.restore();
  return active ?? first;
}

module.exports = GetySearchPlugin;
