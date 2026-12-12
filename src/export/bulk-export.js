globalThis.startTeXportBulkExport = async function (archiveFormat, appearance) {
  "use strict";
  const { scheme = "light", palette = {} } = appearance ?? {};
  if (!["https://overleaf.com", "https://www.overleaf.com"].includes(location.origin)) return;
  if (!/^\/project\/?$/.test(location.pathname)) return;
  if (!["zip", "tar", "tar.gz"].includes(archiveFormat)) return;
  const panelId = "texport-bulk-status";
  const previous = document.getElementById(panelId);
  if (previous?.dataset.running === "true") return;
  previous?.remove();

  const host = document.createElement("div");
  host.id = panelId;
  host.dataset.running = "true";
  const shadow = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      all: initial;
      position: fixed;
      inset: auto max(16px, 4vw) max(16px, 4vh) auto;
      z-index: 2147483647;
      width: min(640px, calc(100vw - max(32px, 8vw)));
    }
    :host([data-progress]) { width: min(500px, calc(100vw - 32px)); }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    section {
      max-height: min(84dvh, calc(100dvh - 32px));
      overflow: auto;
      overscroll-behavior: contain;
      padding: clamp(16px, 3vw, 24px);
      border: 1px solid var(--border);
      border-radius: 16px;
      background: var(--background);
      color: var(--text);
      box-shadow: 0 18px 60px rgb(0 0 0 / 25%);
      font: 14px/1.4 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    header, .toolbar, .actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }
    h2 { margin: 0; font-size: 21px; line-height: 1.3; }
    .status { margin: 8px 0 16px; color: var(--muted); overflow-wrap: anywhere; }
    .status:focus { outline: none; }
    .status.error { color: var(--error); }
    .picker { display: grid; gap: 14px; }
    button, input { font: inherit; }
    button, input[type="search"] {
      min-height: 44px;
      padding: 8px 13px;
      border: 1px solid var(--border);
      border-radius: 11px;
      background: var(--surface);
      color: var(--text);
    }
    button { cursor: pointer; font-weight: 650; }
    button:hover:not(:disabled), .project-list label:hover, .formats label:hover {
      border-color: var(--hover-border);
      background: var(--hover-surface);
    }
    button:disabled { opacity: .48; cursor: not-allowed; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .primary { background: var(--primary); border-color: var(--primary); color: #fff; }
    .primary:hover:not(:disabled) { background: var(--primary-hover); border-color: var(--primary-hover); }
    .search-label { flex: 1 1 220px; min-width: 0; display: grid; gap: 5px; font-weight: 650; }
    input[type="search"] { min-width: 0; width: 100%; }
    .toolbar { align-items: end; }
    .project-list {
      max-height: min(34dvh, 360px);
      overflow: auto;
      overscroll-behavior: contain;
      list-style: none;
      margin: 0;
      padding: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .project-list label, .formats label {
      display: flex;
      align-items: center;
      min-height: 44px;
      padding: 7px 10px;
      gap: 8px;
      cursor: pointer;
      overflow-wrap: anywhere;
      border: 1px solid transparent;
      border-radius: 8px;
    }
    .project-list label:has(input:checked), .formats label:has(input:checked) {
      background: var(--hover-surface);
      border-color: var(--border);
    }
    .project-list li + li { margin-top: 3px; }
    input[type="checkbox"] { flex: none; width: 17px; height: 17px; margin: 0; accent-color: var(--accent); }
    .empty { margin: 0; color: var(--muted); }
    .formats { min-width: 0; margin: 0; padding: 6px 10px 10px; border: 1px solid var(--border); border-radius: 12px; }
    .formats legend { padding: 0 4px; font-weight: 650; }
    .format-options { display: flex; flex-wrap: wrap; gap: 6px; }
    .format-options label { background: var(--surface); }
    .download { justify-self: end; }
    .actions { justify-content: end; }
    @media (max-width: 480px) {
      :host, :host([data-progress]) { inset: auto 12px 12px; width: auto; }
      section { max-height: calc(100dvh - 24px); }
      .download { justify-self: stretch; }
    }
  `);
  shadow.adoptedStyleSheets = [sheet];

  const panel = document.createElement("section");
  panel.setAttribute("aria-label", "TeXport bulk backup");
  panel.style.colorScheme = scheme === "dark" ? "dark" : "light";
  for (const [property, value] of Object.entries(palette)) panel.style.setProperty(property, value);

  const header = document.createElement("header");
  const heading = document.createElement("h2");
  heading.textContent = "TeXport bulk backup";
  const status = document.createElement("p");
  status.className = "status";
  status.tabIndex = -1;
  status.setAttribute("role", "status");
  let errorTimer;
  function showError(message) {
    clearTimeout(errorTimer);
    status.className = "status error";
    status.textContent = message;
    errorTimer = setTimeout(() => {
      status.className = "status";
      status.textContent = "";
    }, 6000);
  }
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "Close";
  dismiss.hidden = true;
  dismiss.addEventListener("click", () => host.remove());
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented && !dismiss.hidden) {
      event.preventDefault();
      host.remove();
    }
  });
  const stop = document.createElement("button");
  stop.type = "button";
  stop.textContent = "Stop backup";
  stop.hidden = true;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "primary";
  retry.textContent = "Retry failed exports";
  retry.hidden = true;
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  save.textContent = "Download prepared archive";
  save.hidden = true;
  const report = document.createElement("button");
  report.type = "button";
  report.textContent = "Download CSV report";
  report.hidden = true;
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(stop, save, retry, report);
  header.append(heading, dismiss);
  panel.append(header, status, actions);
  shadow.append(panel);
  document.body.append(host);

  const { requestJson, exportProject, safeProjectTitle, truncateName, maxPathPartBytes } = globalThis.TeXportProjectExport;

  async function listProjects() {
    const projects = new Map();
    const page = { size: 50 };
    while (true) {
      const result = await requestJson("/api/project", { page });
      if (!Array.isArray(result.projects) || !Number.isSafeInteger(result.totalSize)) {
        throw new Error("Overleaf returned an invalid project list.");
      }
      const previousSize = projects.size;
      for (const project of result.projects) {
        const id = project.id ?? project._id;
        if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) {
          throw new Error("Overleaf returned an invalid project ID.");
        }
        projects.set(id, { id, name: typeof project.name === "string" && project.name.trim() ? project.name : "Overleaf Project" });
        page.lastId = id;
      }
      if (projects.size >= result.totalSize) return [...projects.values()];
      if (projects.size === previousSize) {
        throw new Error("Could not retrieve all pages of the Overleaf project list.");
      }
    }
  }

  const formatLabels = { tex: "LaTeX source (.tex)", pdf: "PDF", docx: "Word", md: "Markdown", html: "HTML" };

  function requestDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    try {
      // Keep the object URL and the click outside the shared page DOM.
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  function buildBackupProjects(projects) {
    const named = projects.map(project => {
      const safeTitle = safeProjectTitle(project.name);
      return {
        ...project,
        safeTitle,
        basename: truncateName(safeTitle, maxPathPartBytes - ".docx".length),
        folder: truncateName(safeTitle, maxPathPartBytes)
      };
    });

    const reserved = new Set(named.map(({ folder }) => folder.toLowerCase()));
    const used = new Set();
    const nextNumber = new Map();
    return named.map(({ safeTitle, ...project }) => {
      const key = project.folder.toLowerCase();
      if (used.has(key)) {
        let number = nextNumber.get(key) ?? 2;
        do {
          const suffix = ` (${number++})`;
          project.folder = truncateName(safeTitle, maxPathPartBytes - suffix.length) + suffix;
        } while (reserved.has(project.folder.toLowerCase()) || used.has(project.folder.toLowerCase()));
        nextNumber.set(key, number);
      }
      used.add(project.folder.toLowerCase());
      return {
        ...project,
        remaining: new Set(selectedFormats),
        files: {},
        archives: [],
        errors: []
      };
    });
  }

  let backupProjects = [];
  let selectedFormats = [];
  let pending = [];
  let prepared = [];
  let attempt = 0;
  let stopped = false;
  let runProjectCount = 0;
  let activeBackup;

  stop.addEventListener("click", () => {
    if (!activeBackup || activeBackup.signal.aborted) return;
    stop.disabled = true;
    status.textContent = "Stopping backup…";
    activeBackup.abort();
  });

  async function downloadPrepared(signal) {
    const entries = Object.create(null);
    for (const { folder, files, errors } of prepared) {
      for (const [filename, value] of Object.entries(files)) {
        entries[`${folder}/${filename}`] = value;
      }
      if (errors.length) entries[`${folder}/export-errors.txt`] = errors.join("\n") + "\n";
    }
    status.textContent = "Packaging backup…";
    const archive = await globalThis.createTeXportProjectArchive(entries, archiveFormat, signal);
    // Let Stop run before handing a newly packaged archive to the browser.
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();

    const suffix = `${attempt ? `-retry-${attempt}` : ""}${stopped ? "-partial" : ""}`;
    const filename = `TeXport-backup${suffix}.${archiveFormat}`;
    requestDownload(archive, filename);
    for (const project of prepared) {
      project.archives.push(filename);
      project.files = {};
    }
    status.textContent = `Requested ${filename} with ${prepared.length} of ${runProjectCount} project folders. Check browser downloads.`;
    prepared = [];
  }

  function csvCell(value) {
    // Spreadsheet apps can interpret project names and error messages as formulas.
    const safe = /^(?:[\t\r\n]|\s*[=+@\-＝＋＠－])/u.test(value) ? `'${value}` : value;
    return `"${safe.replaceAll('"', '""')}"`;
  }

  report.addEventListener("click", () => {
    const rows = [
      ["Project name", "Project ID", "Project folder", "Archive downloads requested", ...Object.values(formatLabels), "Errors"]
    ];
    for (const { id, name, folder, basename, archives, remaining, files, errors, stopped } of backupProjects) {
      const results = Object.keys(formatLabels).map(format => {
        if (!selectedFormats.includes(format)) return "Not selected";
        if (remaining.has(format)) return stopped ? "Stopped" : "Failed";
        if (Object.hasOwn(files, `${basename}.${format}`)) return "Generated, archive pending";
        return "Included in requested archive";
      });
      rows.push([name, id, archives.length ? folder : "", archives.join("\n"), ...results, errors.join("\n")]);
    }
    const csv = rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
    requestDownload(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }), "TeXport-backup-report.csv");
  });

  function finishRun() {
    activeBackup = undefined;
    host.dataset.running = "false";
    stop.hidden = true;
    save.hidden = !prepared.length;
    retry.hidden = stopped || !!prepared.length || !pending.length;
    report.hidden = false;
    dismiss.hidden = false;
  }

  async function run(retrying) {
    host.dataset.running = "true";
    activeBackup = new AbortController();
    const { signal } = activeBackup;
    stopped = false;
    stop.hidden = stop.disabled = false;
    save.hidden = retry.hidden = report.hidden = dismiss.hidden = true;
    clearTimeout(errorTimer);
    status.className = "status";
    const projects = pending;
    runProjectCount = projects.length;
    pending = [];
    const completed = new Set();
    let next = 0;
    async function worker() {
      while (next < projects.length) {
        const index = next++;
        const project = projects[index];
        signal.throwIfAborted();
        const action = retrying ? "Retrying" : "Exporting";
        status.textContent = `${action} ${index + 1} of ${projects.length}: ${project.name}`;
        project.errors = [];
        try {
          await exportProject(project, signal);
        } catch (error) {
          signal.throwIfAborted();
          project.errors.push(error.message || "Could not export this project.");
        }
        const files = Object.entries(project.files);
        for (const [name, bytes] of files) project.files[name] = new Blob([bytes]);
        completed.add(project);
        // Yield for Stop between locally generated files.
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    try {
      // Limit simultaneous source downloads and compiles on Overleaf.
      const workers = await Promise.allSettled(Array.from({ length: Math.min(2, projects.length) }, worker));
      prepared = projects.filter(project => completed.has(project) && Object.keys(project.files).length);
      pending = projects.filter(project => completed.has(project) && project.remaining.size);
      const failed = workers.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      signal.throwIfAborted();
      if (prepared.length) await downloadPrepared(signal);
      else showError("No files were generated. See the CSV report for details.");
    } catch (error) {
      if (signal.aborted) {
        stopped = true;
        for (const project of projects) {
          if (completed.has(project)) continue;
          project.stopped = true;
          for (const format of selectedFormats) {
            if (Object.hasOwn(project.files, `${project.basename}.${format}`)) project.remaining.add(format);
          }
          project.files = {};
        }
        status.textContent = prepared.length
          ? `Backup stopped. Project folders ready to download: ${prepared.length}.`
          : "Backup stopped. No project folders were prepared.";
      } else {
        showError(error.message || "Bulk backup failed.");
      }
    } finally {
      finishRun();
    }
  }

  save.addEventListener("click", async () => {
    if (host.dataset.running === "true" || !prepared.length) return;
    host.dataset.running = "true";
    activeBackup = new AbortController();
    const { signal } = activeBackup;
    stop.hidden = stop.disabled = false;
    save.hidden = report.hidden = dismiss.hidden = true;
    clearTimeout(errorTimer);
    status.className = "status";
    try {
      await downloadPrepared(signal);
    } catch (error) {
      if (signal.aborted) {
        stopped = true;
        status.textContent = "Packaging stopped. The prepared files are still available.";
      } else {
        showError(error.message || "Could not package the backup.");
      }
    } finally {
      finishRun();
    }
  });

  retry.addEventListener("click", () => {
    if (host.dataset.running === "true" || retry.hidden || !pending.length) return;
    attempt++;
    return run(true);
  });
  try {
    status.textContent = "Reading your Overleaf projects…";
    const projects = await listProjects();
    if (!projects.length) {
      status.textContent = "No projects found.";
      return;
    }

    const picker = document.createElement("div");
    picker.className = "picker";
    const toolbar = document.createElement("div");
    toolbar.className = "toolbar";
    const searchLabel = document.createElement("label");
    searchLabel.className = "search-label";
    searchLabel.textContent = "Search projects";
    const search = document.createElement("input");
    search.type = "search";
    searchLabel.append(search);

    const list = document.createElement("ul");
    list.className = "project-list";
    list.setAttribute("aria-label", "Projects");
    const noMatches = document.createElement("p");
    noMatches.className = "empty";
    noMatches.textContent = "No projects match your search.";

    const toggleAll = document.createElement("button");
    toggleAll.type = "button";
    const download = document.createElement("button");
    download.type = "button";
    download.className = "primary download";
    download.textContent = "Download selected projects";

    const formats = document.createElement("fieldset");
    formats.className = "formats";
    const legend = document.createElement("legend");
    legend.textContent = "File formats";
    const formatChoices = document.createElement("div");
    formatChoices.className = "format-options";
    formats.append(legend, formatChoices);
    const formatOptions = Object.entries(formatLabels).map(([format, title]) => {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = format;
      checkbox.checked = true;
      label.append(checkbox, ` ${title}`);
      formatChoices.append(label);
      return checkbox;
    });

    const nameCounts = new Map();
    for (const { name } of projects) {
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    }
    const rows = projects.map(project => {
      const row = document.createElement("li");
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      const title = nameCounts.get(project.name) > 1
        ? `${project.name} (${project.id})`
        : project.name;
      label.append(checkbox, ` ${title}`);
      row.append(label);
      list.append(row);
      return { project, row, checkbox, title: title.toLowerCase() };
    });

    function updateSelection() {
      const count = rows.filter(({ checkbox }) => checkbox.checked).length;
      const hasFormat = formatOptions.some(option => option.checked);
      status.textContent = hasFormat
        ? `${count} of ${projects.length} projects selected.`
        : "Choose at least one file format.";
      download.disabled = count === 0 || !hasFormat;
      toggleAll.textContent = count === projects.length ? "Clear selection" : "Select all projects";
    }

    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      for (const { row, title } of rows) row.hidden = !title.includes(query);
      noMatches.hidden = rows.some(({ row }) => !row.hidden);
      list.hidden = !noMatches.hidden;
    });
    list.addEventListener("change", updateSelection);
    formats.addEventListener("change", updateSelection);
    toggleAll.addEventListener("click", () => {
      const select = rows.some(({ checkbox }) => !checkbox.checked);
      for (const { checkbox } of rows) checkbox.checked = select;
      updateSelection();
    });
    download.addEventListener("click", () => {
      if (host.dataset.running === "true" || download.disabled) return;
      selectedFormats = formatOptions.filter(option => option.checked).map(option => option.value);
      const projectsToBackUp = rows.filter(({ checkbox }) => checkbox.checked).map(({ project }) => project);
      backupProjects = buildBackupProjects(projectsToBackUp);
      pending = backupProjects;
      picker.remove();
      host.dataset.progress = "";
      status.focus({ preventScroll: true });
      return run(false);
    });

    noMatches.hidden = true;
    toolbar.append(searchLabel, toggleAll);
    picker.append(toolbar, list, noMatches, formats, download);
    panel.insertBefore(picker, actions);
    updateSelection();
    search.focus({ preventScroll: true });
  } catch (error) {
    showError(error.message || "Could not read the project list.");
  } finally {
    host.dataset.running = "false";
    dismiss.hidden = false;
  }
};

// Firefox clones the completion value of an injected script.
void 0;
