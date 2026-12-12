/* Local, dependency-free conversion of common LaTeX project content. */
(function (root) {
  "use strict";

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    return value;
  });

  function updateCrc32(bytes, crc = -1) {
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
    return crc;
  }

  function crc32(bytes) {
    return (updateCrc32(bytes) ^ -1) >>> 0;
  }

  function zipWriter(limit) {
    const parts = [];
    const central = [];
    let offset = 0;
    let totalSize = 22;
    return {
      add(name, data, size, check, packedSize = size, method = 0) {
        const nameBytes = encoder.encode(name);
        totalSize += 76 + 2 * nameBytes.length + packedSize;
        if (nameBytes.length > 65535 || size > 0xffffffff || totalSize > limit) throw new Error("Export exceeded its size limit.");
        if (central.length >= 65534) throw new Error("Too many files for a ZIP archive.");
        const local = new Uint8Array(30 + nameBytes.length);
        const view = new DataView(local.buffer);
        view.setUint32(0, 0x04034b50, true);
        view.setUint16(4, 20, true);
        view.setUint16(6, 0x0800, true);
        view.setUint16(8, method, true);
        view.setUint32(14, check, true);
        view.setUint32(18, packedSize, true);
        view.setUint32(22, size, true);
        view.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        parts.push(local, data);

        const entry = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(entry.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, method, true);
        cv.setUint32(16, check, true);
        cv.setUint32(20, packedSize, true);
        cv.setUint32(24, size, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(42, offset, true);
        entry.set(nameBytes, 46);
        central.push(entry);
        offset += local.length + packedSize;
      },
      finish() {
        const centralSize = central.reduce((sum, item) => sum + item.length, 0);
        const end = new Uint8Array(22);
        const ev = new DataView(end.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(8, central.length, true);
        ev.setUint16(10, central.length, true);
        ev.setUint32(12, centralSize, true);
        ev.setUint32(16, offset, true);
        return { parts: parts.concat(central, end), size: totalSize };
      }
    };
  }

  function writeZip(files, limit = 0xffffffff) {
    const writer = zipWriter(limit);
    for (const [name, value] of Object.entries(files)) {
      const data = typeof value === "string" ? encoder.encode(value) : value;
      writer.add(name, data, data.length, crc32(data));
    }
    const { parts, size } = writer.finish();
    const output = new Uint8Array(size);
    let cursor = 0;
    for (const part of parts) {
      output.set(part, cursor);
      cursor += part.length;
    }
    return output;
  }

  async function writeZipBlob(files, signal) {
    const writer = zipWriter(0xffffffff);
    for (const [name, value] of Object.entries(files)) {
      signal?.throwIfAborted();
      const blob = value instanceof Blob ? value : new Blob([value]);
      let crc = -1;
      // Keep checksum callbacks in the extension realm. Firefox can deny access
      // to a content-script transformer passed to the page's stream constructor.
      const chunkSize = 1024 * 1024;
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        signal?.throwIfAborted();
        const chunk = await blob.slice(offset, offset + chunkSize).arrayBuffer();
        crc = updateCrc32(new Uint8Array(chunk), crc);
      }
      signal?.throwIfAborted();
      const stream = blob.stream().pipeThrough(new CompressionStream("deflate-raw"), { signal });
      const compressed = await new Response(stream).blob();
      signal?.throwIfAborted();
      const deflated = compressed.size < blob.size;
      const payload = deflated ? compressed : blob;
      writer.add(name, payload, blob.size, (crc ^ -1) >>> 0, payload.size, deflated ? 8 : 0);
    }
    return new Blob(writer.finish().parts, { type: "application/zip" });
  }

  async function readBounded(stream, limit) {
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new Error("Export exceeded its size limit.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  async function readZip(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50 &&
          i + 22 + view.getUint16(i + 20, true) === bytes.length) { end = i; break; }
    }
    if (end < 0) throw new Error("Overleaf did not return a ZIP archive. Sign in again and retry.");
    const count = view.getUint16(end + 10, true);
    let cursor = view.getUint32(end + 16, true);
    if (count === 65535 || cursor === 0xffffffff) throw new Error("ZIP64 projects are not supported.");
    const directoryStart = cursor;
    if (view.getUint32(end + 4, true) !== 0 ||
        view.getUint16(end + 8, true) !== count ||
        directoryStart + view.getUint32(end + 12, true) !== end) {
      throw new Error("The source ZIP has an invalid directory.");
    }
    const entries = new Map();
    const localRanges = [];
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) {
        throw new Error("The source ZIP has an invalid directory.");
      }
      const flags = view.getUint16(cursor + 8, true);
      const method = view.getUint16(cursor + 10, true);
      const check = view.getUint32(cursor + 16, true);
      const compressedSize = view.getUint32(cursor + 20, true);
      const size = view.getUint32(cursor + 24, true);
      const nameLength = view.getUint16(cursor + 28, true);
      const extraLength = view.getUint16(cursor + 30, true);
      const commentLength = view.getUint16(cursor + 32, true);
      const localOffset = view.getUint32(cursor + 42, true);
      const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
      cursor += 46 + nameLength + extraLength + commentLength;
      if (cursor > end || !name || /^[\/]|^[a-z]:|[\\\u0000-\u001f]/i.test(name) ||
          name.split("/").includes("..") || entries.has(name)) {
        throw new Error("The source ZIP has an invalid or unsafe path.");
      }
      if (flags & 1 || ![0, 8].includes(method)) throw new Error("The source ZIP uses an unsupported compression method.");
      if (name.endsWith("/")) continue;
      if (localOffset + 30 > directoryStart || view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error("The source ZIP has an invalid file header.");
      }
      const localNameLength = view.getUint16(localOffset + 26, true);
      const dataOffset = localOffset + 30 + localNameLength + view.getUint16(localOffset + 28, true);
      if (dataOffset + compressedSize > directoryStart) throw new Error("The source ZIP is incomplete.");
      const localName = decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength));
      if (localName !== name || view.getUint16(localOffset + 6, true) !== flags ||
          view.getUint16(localOffset + 8, true) !== method ||
          (!(flags & 8) && (view.getUint32(localOffset + 14, true) !== check ||
            view.getUint32(localOffset + 18, true) !== compressedSize ||
            view.getUint32(localOffset + 22, true) !== size))) {
        throw new Error("The source ZIP has inconsistent file headers.");
      }
      localRanges.push([localOffset, dataOffset + compressedSize]);
      entries.set(name, { method, check, size, dataOffset, compressedSize });
    }

    if (cursor !== end) throw new Error("The source ZIP has an invalid directory.");
    localRanges.sort(([first], [second]) => first - second);
    let previousEnd = 0;
    for (const [start, finish] of localRanges) {
      if (start < previousEnd) throw new Error("The source ZIP has overlapping file entries.");
      previousEnd = finish;
    }
    let remaining = 128 * 1024 * 1024;
    async function read(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (entry.size > Math.min(remaining, 32 * 1024 * 1024)) {
        throw new Error("ZIP extraction exceeded its size limit.");
      }
      if (entry.method === 0 && entry.compressedSize !== entry.size) {
        throw new Error("The source ZIP has an invalid stored entry size.");
      }
      remaining -= entry.size;
      const compressed = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
      let output;
      if (entry.method === 0) {
        output = compressed;
      } else {
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        output = await readBounded(stream, entry.size);
      }
      if (output.length !== entry.size || crc32(output) !== entry.check) throw new Error(`The ZIP entry ${name} is damaged.`);
      return output;
    }
    return { names: [...entries.keys()], read };
  }

  function normalizePath(path) {
    const parts = [];
    for (const segment of path.replace(/\\/g, "/").split("/")) {
      if (segment === "..") parts.pop();
      else if (segment && segment !== ".") parts.push(segment);
    }
    return parts.join("/");
  }

  function stripComments(text) {
    return text.replace(/(^|[^\\\n])%.*/gm, "$1");
  }

  function namedMain(names) {
    return names.find(name => /^main\.tex$/i.test(name)) ||
      names.find(name => /(^|\/)main\.tex$/i.test(name));
  }

  const documentClass = /\\documentclass(?:\[[^\]]*\])?\s*\{/;

  async function getMainSource(zip) {
    const names = zip.names.filter(name => /\.tex$/i.test(name));
    if (!names.length) throw new Error("This project has no .tex source file.");
    const main = namedMain(names);
    if (main) return { name: main, bytes: await zip.read(main) };
    let first;
    for (const name of names) {
      const bytes = await zip.read(name);
      first ??= { name, bytes };
      if (documentClass.test(stripComments(decoder.decode(bytes)))) return { name, bytes };
    }
    return first;
  }

  async function getProjectText(zip) {
    const texFiles = zip.names.filter(name => /\.tex$/i.test(name));
    if (!texFiles.length) throw new Error("This project has no .tex source file to convert.");
    const contents = new Map();
    let sourceSize = 0;
    for (const name of texFiles) {
      const bytes = await zip.read(name);
      sourceSize += bytes.length;
      if (sourceSize > 8 * 1024 * 1024) throw new Error("LaTeX source exceeded its size limit.");
      contents.set(name, decoder.decode(bytes));
    }
    const main = namedMain(texFiles) ||
      texFiles.find(name => documentClass.test(contents.get(name))) || texFiles[0];
    const ancestors = new Set();
    let includeBudget = 8 * 1024 * 1024;
    function expand(name, depth = 0) {
      if (depth >= 64) throw new Error("LaTeX includes are nested too deeply.");
      if (ancestors.has(name)) return "";
      const source = contents.get(name) || "";
      includeBudget -= source.length;
      if (includeBudget < 0) throw new Error("Expanded LaTeX source exceeded its size limit.");
      ancestors.add(name);
      const dir = name.includes("/") ? name.slice(0, name.lastIndexOf("/") + 1) : "";
      const text = stripComments(source).replace(/\\(?:input|include|subfile)\s*\{([^{}]+)\}/g, (original, path) => {
        const candidate = normalizePath(dir + (path.endsWith(".tex") ? path : `${path}.tex`));
        return contents.has(candidate) ? `\n${expand(candidate, depth + 1)}\n` : original;
      });
      ancestors.delete(name);
      return text;
    }
    let text = expand(main);
    const start = text.indexOf("\\begin{document}");
    const preamble = start >= 0 ? text.slice(0, start) : "";
    if (start >= 0) text = text.slice(start + "\\begin{document}".length);
    const stop = text.indexOf("\\end{document}");
    if (stop >= 0) text = text.slice(0, stop);
    return { main, text, preamble };
  }

  function readGroup(text, start) {
    while (start < text.length && /\s/.test(text[start])) start++;
    if (text[start] !== "{") return null;
    let depth = 1;
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) return { text: text.slice(start + 1, i), end: i + 1 };
    }
    return null;
  }

  function commandArgument(text, name) {
    const command = new RegExp("\\\\" + name + "\\*?\\s*(?:\\[[^\\]]*\\]\\s*)?(?=\\{)").exec(text);
    return command ? readGroup(text, command.index + command[0].length)?.text : undefined;
  }

  function xmlEscape(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  }

  function htmlEscape(text) { return xmlEscape(text); }

  function parseInline(source, depth = 0, budget = { groupCharacters: Math.max(8192, 16 * source.length) }) {
    if (depth >= 64) throw new Error("LaTeX formatting is nested too deeply.");
    const segments = [];
    const missingClosers = new Set();
    function closingDelimiter(delimiter, start) {
      if (missingClosers.has(delimiter)) return -1;
      const end = source.indexOf(delimiter, start);
      if (end < 0) missingClosers.add(delimiter);
      return end;
    }
    const commandPattern = /\\([a-zA-Z@]+)\*?\s*/y;
    let plain = "";
    const flush = () => { if (plain) { segments.push({ type: "text", text: plain }); plain = ""; } };
    function group(start) {
      if (source[start] !== "{") return null;
      let depth = 1;
      for (let i = start + 1; i < source.length; i++) {
        if (--budget.groupCharacters < 0) throw new Error("LaTeX formatting exceeded its processing limit.");
        if (source[i] === "{" && source[i - 1] !== "\\") depth++;
        if (source[i] === "}" && source[i - 1] !== "\\" && --depth === 0) {
          return { text: source.slice(start + 1, i), end: i + 1 };
        }
      }
      return null;
    }
    for (let i = 0; i < source.length;) {
      if (source[i] === "$" && source[i - 1] !== "\\") {
        const delimiter = source[i + 1] === "$" ? "$$" : "$";
        const end = closingDelimiter(delimiter, i + delimiter.length);
        if (end > i) {
          flush(); segments.push({ type: "math", text: source.slice(i + delimiter.length, end), display: delimiter === "$$" });
          i = end + delimiter.length; continue;
        }
      }
      if (source.startsWith("\\(", i) || source.startsWith("\\[", i)) {
        const display = source[i + 1] === "[";
        const end = closingDelimiter(display ? "\\]" : "\\)", i + 2);
        if (end > i + 2) {
          flush();
          segments.push({ type: "math", text: source.slice(i + 2, end), display });
          i = end + 2;
          continue;
        }
      }
      if (source[i] === "{" && source[i - 1] !== "\\") {
        const value = group(i);
        if (value) {
          flush();
          for (const segment of parseInline(value.text, depth + 1, budget)) segments.push(segment);
          i = value.end;
          continue;
        }
      }
      if (source[i] === "\\") {
        if (i + 1 < source.length && "%&_#$\u007b}".includes(source[i + 1])) {
          plain += source[i + 1]; i += 2; continue;
        }
        commandPattern.lastIndex = i;
        const command = commandPattern.exec(source);
        if (command) {
          const next = i + command[0].length;
          const name = command[1];
          if (name === "LaTeX" || name === "TeX") { plain += name; i = next; continue; }
          if (name === "url") {
            const url = group(next);
            if (url) {
              flush();
              segments.push({ type: "link", url: url.text, children: [{ type: "text", text: url.text }] });
              i = url.end;
              continue;
            }
          }
          if (name === "href") {
            const url = group(next);
            const label = url && group(url.end);
            if (label) { flush(); segments.push({ type: "link", url: url.text, children: parseInline(label.text, depth + 1, budget) }); i = label.end; continue; }
          }
          const value = group(next);
          if (value) {
            if (["label", "index"].includes(name)) { i = value.end; continue; }
            if (["cite", "citep", "citet"].includes(name)) {
              plain += `[${value.text}]`; i = value.end; continue;
            }
            if (["ref", "eqref", "autoref"].includes(name)) {
              plain += value.text; i = value.end; continue;
            }
            const type = ["textbf", "textsc"].includes(name) ? "bold" :
              ["textit", "emph"].includes(name) ? "italic" : name === "texttt" ? "code" :
                name === "footnote" ? "footnote" : null;
            flush();
            if (type) segments.push({ type, children: parseInline(value.text, depth + 1, budget) });
            else for (const segment of parseInline(value.text, depth + 1, budget)) segments.push(segment);
            i = value.end; continue;
          }
          i = next; continue;
        }
      }
      plain += source[i] === "~" ? " " : source[i];
      i++;
    }
    flush();
    return segments;
  }

  function inlineText(source) {
    function flatten(items) {
      return items.map(item => item.children ? flatten(item.children) : item.text).join("");
    }
    return flatten(parseInline(source)).replace(/\s+/g, " ").trim();
  }

  function tableCell(text) {
    const cell = { text: text.replace(/\s+/g, " "), colSpan: 1, rowSpan: 1 };
    for (const [command, span] of [["multicolumn", "colSpan"], ["multirow", "rowSpan"]]) {
      const prefix = "\\" + command;
      if (!cell.text.startsWith(prefix)) continue;
      const count = readGroup(cell.text, prefix.length);
      const spec = count && readGroup(cell.text, count.end);
      const value = spec && readGroup(cell.text, spec.end);
      if (!value || cell.text.slice(value.end).trim() || !/^[1-9]\d?$/.test(count.text.trim())) continue;
      cell[span] = Number(count.text);
      cell.text = value.text;
      if (span === "colSpan") cell.align = spec.text.match(/[lcr]/)?.[0];
    }
    return cell;
  }

  function parseTable(text, alignment) {
    const rows = [];
    let cells = [];
    let headerRows = 0;
    let start = 0;
    let depth = 0;
    let math = false;
    let cellCount = 0;
    function addCell(end) {
      if (cells.length >= 63 || ++cellCount > 10000) throw new Error("The table is too large to export.");
      const value = text.slice(start, end).replace(/\\(?:toprule|midrule|bottomrule|hline|cline\s*\{[^}]*\})(?![a-zA-Z])/g, "").trim();
      cells.push(tableCell(value));
    }
    function addRow() {
      if (cells.some(cell => cell.text || cell.colSpan > 1 || cell.rowSpan > 1) || cells.length > 1) rows.push(cells);
      cells = [];
    }
    for (let i = 0; i < text.length; i++) {
      const character = text[i];
      if (character === "\\") {
        if (depth === 0 && !math && text[i + 1] === "\\") {
          addCell(i);
          addRow();
          i++;
          const spacing = /^\[[^\]\n]*\]/.exec(text.slice(i + 1, i + 65));
          if (spacing) i += spacing[0].length;
          start = i + 1;
        } else {
          if (!cells.length && !headerRows && rows.length &&
              (text.startsWith("\\midrule", i) || text.startsWith("\\hline", i)) &&
              !text.slice(start, i).trim()) headerRows = rows.length;
          if (text[i + 1] === "(" || text[i + 1] === ")") math = text[i + 1] === "(";
          i++;
        }
      } else if (character === "$") math = !math;
      else if (character === "{") depth++;
      else if (character === "}") depth = Math.max(0, depth - 1);
      else if (character === "&" && depth === 0 && !math) {
        addCell(i);
        start = i + 1;
      }
    }
    addCell(text.length);
    addRow();

    const grid = [];
    const spans = new Map();
    let width = alignment.length;
    let placementCount = 0;
    for (const [rowIndex, row] of rows.entries()) {
      const placed = [];
      let column = 0;
      const active = position => {
        const span = spans.get(position);
        return span && span.start < rowIndex && span.end > rowIndex;
      };
      for (const cell of row) {
        if (active(column) && !cell.text && cell.colSpan === 1 && cell.rowSpan === 1) {
          column++;
          continue;
        }
        while (Array.from({ length: cell.colSpan }, (_, offset) => column + offset).some(active)) column++;
        if (column + cell.colSpan > 63) throw new Error("The table is too large to export.");
        cell.column = column;
        cell.rowSpan = Math.min(cell.rowSpan, rows.length - rowIndex);
        if (cell.rowSpan > 1) {
          const span = { cell, start: rowIndex, end: rowIndex + cell.rowSpan };
          for (let offset = 0; offset < cell.colSpan; offset++) spans.set(column + offset, span);
        }
        placed.push(cell);
        column += cell.colSpan;
      }
      for (const [position, span] of spans) {
        if (position === span.cell.column && active(position)) {
          placed.push({ ...span.cell, text: "", rowSpan: 1, continuation: true });
        }
      }
      placed.sort((left, right) => left.column - right.column);
      width = Math.max(width, column);
      placementCount += placed.length;
      if (width > 63 || placementCount > 10000) throw new Error("The table is too large to export.");
      grid.push(placed);
    }
    if (width * grid.length > 10000) throw new Error("The table is too large to export.");
    return { type: "table", rows: grid, alignment, width, headerRows: Math.min(headerRows, grid.length) };
  }

  function parseBlocks(text, { preamble = "" } = {}) {
    const blocks = [];
    let lineCount = 1;
    for (const _ of text.matchAll(/\r\n|[\r\n]/g)) {
      if (++lineCount > 200000) throw new Error("LaTeX source has too many lines.");
    }
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let paragraph = [];
    let currentItem;
    const lists = [];
    let nextList = 0;
    let titleEmitted = false;
    let lineCharacterBudget = Math.max(8192, 4 * text.length);
    let blockScanBudget = lines.length * 2;
    const usesChapters = lines.some(line => /^\s*\\chapter\b/.test(line));
    const flush = () => {
      const value = paragraph.join(" ").trim();
      if (currentItem) {
        if (value) currentItem.text += (currentItem.text ? " " : "") + value;
        currentItem = undefined;
      } else if (value) {
        const parent = lists.at(-1)?.item;
        blocks.push(parent ? {
          type: "listParagraph", listId: parent.listId, level: parent.level, text: value
        } : { type: "paragraph", text: value });
      }
      paragraph = [];
    };
    for (let index = 0; index < lines.length; index++) {
      lineCharacterBudget -= lines[index].length;
      if (lineCharacterBudget < 0) throw new Error("LaTeX blocks exceeded their processing limit.");
      const line = lines[index].trim();
      if (!line) { flush(); continue; }
      if (/^\\maketitle\b/.test(line)) {
        flush();
        if (titleEmitted) continue;
        titleEmitted = true;
        for (const [command, style] of [["title", "Title"], ["author", "Subtitle"], ["date", "Subtitle"]]) {
          const value = commandArgument(preamble, command);
          if (value) blocks.push({ type: "styled", style, text: value.split(/\\and\b|\\\\/).map(part => part.trim()).join(" · ") });
        }
        continue;
      }
      const table = /^\\begin\{(tabular\*?|tabularx)\}(.*)$/.exec(line);
      const equation = /^(\\\[|\$\$|\\begin\{equation\*?\})(.*)$/.exec(line);
      if (table || equation) {
        const [, opening, rest] = table || equation;
        const closing = table ? "\\end{" + opening + "}" : opening === "\\[" ? "\\]" :
          opening === "$$" ? "$$" : opening.replace("begin", "end");
        const remaining = [rest];
        let last = index;
        while (!remaining.at(-1).includes(closing) && last + 1 < lines.length && blockScanBudget > 0) {
          blockScanBudget--;
          remaining.push(lines[++last]);
        }
        if (remaining.at(-1).includes(closing)) {
          flush();
          const tail = remaining.at(-1);
          const end = tail.indexOf(closing);
          remaining[remaining.length - 1] = tail.slice(0, end);
          const content = remaining.join("\n").trim();
          if (table) {
            let args = content.replace(/^\[[^\]]*\]\s*/, "");
            if (opening !== "tabular") args = args.slice(readGroup(args, 0)?.end ?? 0).trimStart();
            const spec = readGroup(args, 0);
            if (spec) {
              if (spec.text.length > 4096) throw new Error("The table column specification is too large to export.");
              const columns = spec.text.match(/[pmb]\{[^}]*\}|[@!><]\{[^}]*\}|[lcrX]/g) ?? [];
              const alignment = columns.filter(column => /^[lcrXpmb]/.test(column)).map(column => column[0]);
              blocks.push(parseTable(args.slice(spec.end), alignment));
            }
            else blocks.push({ type: "paragraph", text: content });
          } else {
            blocks.push({ type: "equation", text: content.replace(/\\label\s*\{[^}]*\}/g, "") });
          }
          const after = tail.slice(end + closing.length).trim();
          if (after) lines[last] = after;
          index = after ? last - 1 : last;
          continue;
        }
      }
      const caption = /^\\caption\b/.test(line) ? commandArgument(line, "caption") : undefined;
      if (caption) {
        flush();
        blocks.push({ type: "styled", style: "Caption", text: caption });
        continue;
      }
      const heading = /^\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\s*\{(.+)\}\s*$/.exec(line);
      if (heading) {
        flush();
        const levels = { part: 1, chapter: 1, section: 1, subsection: 2, subsubsection: 3, paragraph: 4 };
        const level = levels[heading[1]] + (usesChapters && !["part", "chapter"].includes(heading[1]) ? 1 : 0);
        blocks.push({ type: "heading", level, text: heading[2] });
        continue;
      }
      if (/^\\begin\{(?:itemize|enumerate)\}/.test(line)) {
        flush();
        lists.push({ id: ++nextList, type: line.includes("enumerate") ? "number" : "bullet" });
        continue;
      }
      if (/^\\end\{(?:itemize|enumerate)\}/.test(line)) { flush(); lists.pop(); continue; }
      const item = /^\\item(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
      if (item) {
        flush();
        currentItem = { type: "list", listType: lists.at(-1)?.type ?? "bullet", listId: lists.at(-1)?.id ?? 0,
          level: Math.min(8, Math.max(0, lists.length - 1)), text: item[1] };
        if (lists.length) lists.at(-1).item = currentItem;
        blocks.push(currentItem);
        continue;
      }
      const graphic = /\\includegraphics(?:\[[^\]]*\])?\s*\{([^}]+)\}/.exec(line);
      if (graphic) {
        flush(); blocks.push({ type: "image", path: graphic[1], text: graphic[1] });
        const caption = /\\caption(?:\[[^\]]*\])?\s*\{([^}]+)\}/.exec(line);
        if (caption) blocks.push({ type: "styled", style: "Caption", text: caption[1] });
        continue;
      }
      if (/^\\begin\{abstract\}/.test(line)) {
        flush();
        blocks.push({ type: "abstract" });
        continue;
      }
      if (/^\\(?:begin|end)\{(?:document|figure\*?|table\*?|center|flushleft|flushright|abstract)\}/.test(line)) {
        flush();
        continue;
      }
      if (/^\\(?:label|bibliography|bibliographystyle|pagestyle|thispagestyle)\s*\{/.test(line)) continue;

      paragraph.push(line);
    }
    flush();
    return blocks;
  }

  function safeBaseName(name) {
    return String(name || "Overleaf_Project").replace(/[^\p{L}\p{Nd}]/gu, "_") || "Overleaf_Project";
  }

  root.TeXportConverter = {
    readBounded, readZip, writeZip, writeZipBlob, getMainSource, getProjectText, parseBlocks, parseInline, inlineText,
    xmlEscape, htmlEscape, safeBaseName, normalizePath
  };
  if (typeof module !== "undefined") module.exports = root.TeXportConverter;
})(globalThis);
