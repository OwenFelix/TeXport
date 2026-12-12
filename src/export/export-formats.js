(function (root) {
  "use strict";

  const core = root.TeXportConverter;
  const { parseInline, xmlEscape, htmlEscape, normalizePath, writeZip } = core;

  const maxExportBytes = 128 * 1024 * 1024;
  const encoder = new TextEncoder();

  function boundedParts() {
    const parts = [];
    let size = 0;
    return {
      push(part) {
        size += encoder.encode(part).length + 2;
        if (size > maxExportBytes) throw new Error("Export exceeded its size limit.");
        parts.push(part);
      },
      join(separator) { return parts.join(separator); }
    };
  }

  function safeLink(value) {
    return /^(https?:\/\/|mailto:)/i.test(value) && !/[\s<>\\\u0000-\u001f\u007f]/.test(value)
      ? value : null;
  }

  function markdownText(text) {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/[\\`*_[\]#!|+~=-]/g, "\\$&");
  }

  function markdownInline(items) {
    return items.map(item => {
      if (item.type === "text") return markdownText(item.text);
      if (item.type === "math") {
        const delimiter = item.display ? "$$" : "$";
        const text = item.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
          .replaceAll("[", "&#91;").replaceAll("]", "&#93;");
        return delimiter + text + delimiter;
      }
      if (item.type === "link") {
        const label = markdownInline(item.children);
        const url = safeLink(item.url);
        return url ? `[${label}](${url.replace(/[()]/g, char => char === "(" ? "%28" : "%29")})` : label;
      }
      const value = markdownInline(item.children);
      if (item.type === "bold") return `**${value}**`;
      if (item.type === "italic") return `*${value}*`;
      if (item.type === "code") return `\`${value.replace(/`/g, "\\`")}\``;
      return value;
    }).join("");
  }

  function htmlInline(items) {
    return items.map(item => {
      if (item.type === "text") return htmlEscape(item.text);
      if (item.type === "math") return `<span class="math">${htmlEscape(item.text)}</span>`;
      if (item.type === "link") {
        const href = safeLink(item.url) || "#";
        return `<a href="${htmlEscape(href)}">${htmlInline(item.children)}</a>`;
      }
      const tag = { bold: "strong", italic: "em", code: "code" }[item.type] || "span";
      return `<${tag}>${htmlInline(item.children)}</${tag}>`;
    }).join("");
  }

  const imagePathIndexes = new WeakMap();
  function resolveImagePath(names, main, path) {
    if (!imagePathIndexes.has(names)) imagePathIndexes.set(names, new Set(names));
    const paths = imagePathIndexes.get(names);
    const dir = main.includes("/") ? main.slice(0, main.lastIndexOf("/") + 1) : "";
    const direct = normalizePath(dir + path);
    const candidates = [direct, ...[".png", ".jpg", ".jpeg", ".gif"].map(ext => direct + ext)];
    return candidates.find(candidate => paths.has(candidate)) || null;
  }

  function imageMime(path) {
    if (/\.png$/i.test(path)) return "image/png";
    if (/\.jpe?g$/i.test(path)) return "image/jpeg";
    if (/\.gif$/i.test(path)) return "image/gif";
    return null;
  }

  function base64(bytes) {
    let output = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      output += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(output);
  }

  async function imageData(zip, main, path) {
    const found = resolveImagePath(zip.names, main, path);
    if (!found || !imageMime(found)) return null;
    const mime = imageMime(found);
    const bytes = await zip.read(found);
    const signatures = {
      "image/png": [[137, 80, 78, 71, 13, 10, 26, 10]],
      "image/jpeg": [[255, 216, 255]],
      "image/gif": [[71, 73, 70, 56, 55, 97], [71, 73, 70, 56, 57, 97]]
    };
    return signatures[mime].some(signature => signature.every((byte, i) => byte === bytes[i]))
      ? { path: found, mime, bytes } : null;
  }

  function tableRow(block, row) {
    const cells = [];
    let column = 0;
    for (const cell of row) {
      while (column < cell.column) cells.push({ text: "", column: column++, colSpan: 1, rowSpan: 1 });
      cells.push(cell);
      column = cell.column + cell.colSpan;
    }
    while (column < block.width) cells.push({ text: "", column: column++, colSpan: 1, rowSpan: 1 });
    return cells;
  }

  function cellAlignment(block, cell) {
    return { c: "center", r: "right" }[cell.align ?? block.alignment[cell.column]] || "left";
  }

  function htmlTable(block, caption = "", position) {
    if (!block.rows.length) return "";
    function rows(from, to, tag) {
      return block.rows.slice(from, to).map(row => {
        const cells = tableRow(block, row).filter(cell => !cell.continuation).map(cell => {
          const colSpan = cell.colSpan > 1 ? ' colspan="' + cell.colSpan + '"' : "";
          const rowSpan = cell.rowSpan > 1 ? ' rowspan="' + cell.rowSpan + '"' : "";
          const align = cellAlignment(block, cell);
          return "<" + tag + colSpan + rowSpan + ' style="text-align:' + align + '">' +
            htmlInline(parseInline(cell.text)) + "</" + tag + ">";
        });
        return "<tr>" + cells.join("") + "</tr>";
      }).join("\n");
    }
    const headerRows = block.headerRows;
    const captionStyle = position === "before" ? ' style="caption-side:top"' : "";
    const captionMarkup = caption ? "<caption" + captionStyle + ">" + htmlInline(parseInline(caption)) + "</caption>\n" : "";
    const header = headerRows ? "<thead>\n" + rows(0, headerRows, "th") + "\n</thead>\n" : "";
    return "<table>\n" + captionMarkup + header + "<tbody>\n" +
      rows(headerRows, block.rows.length, "td") + "\n</tbody>\n</table>";
  }

  function markdownTable(block, caption, position) {
    if (block.headerRows !== 1 || block.rows.some(row => row.some(cell =>
      cell.colSpan > 1 || cell.rowSpan > 1 || cell.continuation))) return htmlTable(block, caption, position);
    const rows = block.rows.map(row => {
      const cells = tableRow(block, row).map(cell => markdownInline(parseInline(cell.text.replace(/\s+/g, " "))).replace(/(?<!\\)\|/g, "\\|"));
      return "| " + cells.join(" | ") + " |";
    });
    const alignments = tableRow(block, block.rows[0]).map(cell =>
      ({ left: ":---", center: ":---:", right: "---:" })[cellAlignment(block, cell)]);
    rows.splice(1, 0, "| " + alignments.join(" | ") + " |");
    if (caption) {
      const label = "*" + markdownInline(parseInline(caption)) + "*";
      if (position === "before") rows.unshift(label, "");
      else rows.push("", label);
    }
    return rows.join("\n");
  }

  async function formatStructure(blocks, renderers) {
    const output = boundedParts();
    const hasTitle = blocks.some(block => block.type === "styled" && block.style === "Title");
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index];
      if (block.type === "list" || block.type === "listParagraph") {
        let end = index + 1;
        while (["list", "listParagraph"].includes(blocks[end]?.type)) end++;
        output.push(renderers.list(blocks.slice(index, end)));
        index = end - 1;
      } else {
        const next = blocks[index + 1];
        if (block.style === "Caption" && ["table", "image"].includes(next?.type)) {
          output.push(await renderers.block(next, block.text, hasTitle, "before"));
          index++;
        } else {
          const caption = ["table", "image"].includes(block.type) && next?.style === "Caption" ? next.text : "";
          output.push(await renderers.block(block, caption, hasTitle, "after"));
          if (caption) index++;
        }
      }
    }
    return output.join("\n\n");
  }

  function markdownList(blocks) {
    const levels = [];
    const output = [];
    for (const block of blocks) {
      const level = Math.min(block.level ?? 0, levels.length);
      levels.length = Math.min(levels.length, level + 1);
      const old = levels[level];
      if (block.type === "listParagraph") {
        const indent = old?.id === block.listId ? old.indent + old.markerLength : 0;
        output.push("", " ".repeat(indent) + markdownInline(parseInline(block.text)), "");
        continue;
      }
      if (old && old.id !== block.listId && level === 0) output.push("", "<!-- -->", "");
      const indent = level ? levels[level - 1].indent + levels[level - 1].markerLength : 0;
      const number = old && old.id === block.listId ? old.number + 1 : 1;
      const marker = block.listType === "number" ? number + ". " : "- ";
      levels[level] = { id: block.listId, number, indent, markerLength: marker.length };
      output.push(" ".repeat(indent) + marker + markdownInline(parseInline(block.text)));
    }
    return output.join("\n");
  }

  function htmlList(blocks) {
    const levels = [];
    const output = [];
    function close() { output.push("</li></" + levels.pop().tag + ">"); }
    for (const block of blocks) {
      const level = Math.min(block.level ?? 0, levels.length);
      while (levels.length > level + 1) close();
      const current = levels[level];
      if (block.type === "listParagraph") {
        output.push("<p>" + htmlInline(parseInline(block.text)) + "</p>");
        continue;
      }
      const tag = block.listType === "number" ? "ol" : "ul";
      if (current && (current.id !== block.listId || current.tag !== tag)) close();
      if (levels.length === level) {
        levels.push({ tag, id: block.listId });
        output.push("<" + tag + ">");
      } else output.push("</li>");
      output.push("<li>" + htmlInline(parseInline(block.text)));
    }
    while (levels.length) close();
    return output.join("");
  }

  async function imageUrl(block, zip, main) {
    const image = await imageData(zip, main, block.path);
    return image ? "data:" + image.mime + ";base64," + base64(image.bytes) : null;
  }

  async function markdown(blocks, zip, main) {
    const body = await formatStructure(blocks, {
      list: markdownList,
      async block(block, caption, hasTitle, position) {
        if (block.type === "table") return markdownTable(block, caption, position);
        if (block.type === "equation") return "$$\n" + block.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
          .replace(/>/g, "&gt;").replaceAll("[", "&#91;").replaceAll("]", "&#93;") + "\n$$";
        if (block.type === "abstract") return (hasTitle ? "##" : "#") + " Abstract";
        if (block.type === "image") {
          const image = await imageUrl(block, zip, main);
          const alt = markdownText(block.text);
          const value = image ? "![" + alt + "](" + image + ")" : "*[Image: " + alt + "]*";
          if (!caption) return value;
          const label = "*" + markdownInline(parseInline(caption)) + "*";
          return position === "before" ? label + "\n\n" + value : value + "\n\n" + label;
        }
        const text = markdownInline(parseInline(block.text));
        if (block.type === "heading") return "#".repeat(Math.min(6, block.level + (hasTitle ? 1 : 0))) + " " + text;
        if (block.style === "Title") return "# " + text;
        if (block.style === "Caption") return "*" + text + "*";
        return text;
      }
    });
    return body + "\n";
  }

  async function html(blocks, zip, main, title) {
    const body = await formatStructure(blocks, {
      list: htmlList,
      async block(block, caption, hasTitle, position) {
        if (block.type === "table") return htmlTable(block, caption, position);
        if (block.type === "equation") return '<div class="math display">' + htmlEscape(block.text) + '</div>';
        if (block.type === "abstract") return hasTitle ? "<h2>Abstract</h2>" : "<h1>Abstract</h1>";
        if (block.type === "image") {
          const image = await imageUrl(block, zip, main);
          const alt = htmlEscape(block.text);
          const content = image ? '<img alt="' + alt + '" src="' + image + '">' : '<p>[Image: ' + alt + ']</p>';
          const label = caption ? "<figcaption>" + htmlInline(parseInline(caption)) + "</figcaption>" : "";
          return "<figure>" + (position === "before" ? label + content : content + label) + "</figure>";
        }
        const text = htmlInline(parseInline(block.text));
        if (block.type === "heading") {
          const tag = "h" + Math.min(6, block.level + (hasTitle ? 1 : 0));
          return "<" + tag + ">" + text + "</" + tag + ">";
        }
        if (block.style === "Title") return '<h1 class="title">' + text + '</h1>';
        if (block.style === "Subtitle") return '<p class="subtitle">' + text + '</p>';
        if (block.style === "Caption") return '<p class="caption">' + text + '</p>';
        return "<p>" + text + "</p>";
      }
    });
    const heading = blocks.find(block => block.style === "Title");
    const pageTitle = heading ? core.inlineText(heading.text) : title;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(pageTitle)}</title><style>body{font:1rem/1.6 system-ui,sans-serif;max-width:48rem;margin:3rem auto;padding:0 1rem;color:#222}img{max-width:100%;height:auto}figure{margin:1.5rem 0}.title,.subtitle{text-align:center}.subtitle,.caption,caption,figcaption{color:#444}.caption,caption,figcaption{font-style:italic}table{border-collapse:collapse;margin:1.5rem 0;max-width:100%}th,td{border:1px solid #cbd5e1;padding:.35rem .7rem;vertical-align:top}th{background:#f4f4f4}caption{caption-side:bottom;padding:.35rem}.math{font-family:serif;white-space:pre-wrap}.display{text-align:center;margin:1rem 0}code{background:#f4f4f4;padding:.1em .3em}</style></head><body>
${body}
</body></html>
`;
  }

  const mathSymbols = Object.freeze({
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ",
    eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν",
    xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ",
    omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ",
    Phi: "Φ", Psi: "Ψ", Omega: "Ω", times: "×", cdot: "⋅", pm: "±", le: "≤", leq: "≤",
    ge: "≥", geq: "≥", neq: "≠", approx: "≈", infty: "∞", partial: "∂", nabla: "∇",
    sum: "∑", int: "∫", prod: "∏", to: "→", in: "∈", ldots: "…", cdots: "⋯",
    sin: "sin", cos: "cos", tan: "tan", log: "log", ln: "ln", exp: "exp"
  });

  function wordText(text) {
    return xmlEscape(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, ""));
  }

  function wordEquation(source) {
    if (source.length > 4096) return null;
    const tokens = source.match(/\\[a-zA-Z]+|\\[\s\S]|\S/gu) ?? [];
    let cursor = 0;
    const run = text => '<m:r><m:t xml:space="preserve">' + wordText(text) + '</m:t></m:r>';
    function atom(depth) {
      if (depth > 32) throw new Error("Equation nesting limit.");
      const token = tokens[cursor++];
      if (!token || ["}", "_", "^"].includes(token)) throw new Error("Incomplete equation.");
      if (token === "{") {
        const expression = sequence(depth + 1);
        if (tokens[cursor++] !== "}") throw new Error("Unclosed equation group.");
        return expression;
      }
      if (/^\\[dt]?frac$/.test(token)) {
        const numerator = atom(depth + 1);
        const denominator = atom(depth + 1);
        return '<m:f><m:num>' + numerator + '</m:num><m:den>' + denominator + '</m:den></m:f>';
      }
      if (token === "\\sqrt") {
        if (tokens[cursor] === "[") throw new Error("Unsupported root degree.");
        return '<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>' +
          atom(depth + 1) + '</m:e></m:rad>';
      }
      if (token === "\\left" || token === "\\right") {
        if (tokens[cursor] === ".") { cursor++; return ""; }
        return atom(depth + 1);
      }
      if (token.startsWith("\\")) {
        const command = token.slice(1);
        if (Object.hasOwn(mathSymbols, command)) return run(mathSymbols[command]);
        if (["{", "}", "%", "#", "&", "_", "$"].includes(command)) return run(command);
        if ([",", ";", ":", "!", "quad", "qquad", " "].includes(command)) return run(" ");
        throw new Error("Unsupported equation command.");
      }
      if (token === "&") throw new Error("Unsupported equation alignment.");
      return run(token === "-" ? "−" : token);
    }

    function sequence(depth) {
      const parts = [];
      while (cursor < tokens.length && tokens[cursor] !== "}") {
        const base = atom(depth);
        let sub;
        let sup;
        while (tokens[cursor] === "^" || tokens[cursor] === "_") {
          const marker = tokens[cursor++];
          if ((marker === "^" ? sup : sub) !== undefined) throw new Error("Repeated equation script.");
          const script = atom(depth + 1);
          if (marker === "^") sup = script;
          else sub = script;
        }
        if (sub !== undefined && sup !== undefined) {
          parts.push('<m:sSubSup><m:e>' + base + '</m:e><m:sub>' + sub + '</m:sub><m:sup>' + sup + '</m:sup></m:sSubSup>');
        } else if (sub !== undefined) {
          parts.push('<m:sSub><m:e>' + base + '</m:e><m:sub>' + sub + '</m:sub></m:sSub>');
        } else if (sup !== undefined) {
          parts.push('<m:sSup><m:e>' + base + '</m:e><m:sup>' + sup + '</m:sup></m:sSup>');
        } else parts.push(base);
      }
      return parts.join("");
    }

    try {
      const expression = sequence(0);
      return expression && cursor === tokens.length ? '<m:oMath>' + expression + '</m:oMath>' : null;
    } catch {
      return null;
    }
  }

  function wordRuns(items, { addLink, addFootnote }, { bold = false, italic = false, code = false, linked = false } = {}) {
    const actions = { addLink, addFootnote };
    return items.map(item => {
      if (item.children) {
        if (item.type === "footnote" && addFootnote && !linked) {
          const note = addFootnote(item.children);
          return '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="' + note + '"/></w:r>';
        }
        const url = item.type === "link" && addLink && !linked && safeLink(item.url);
        if (url) {
          const id = addLink(url);
          const label = wordRuns(item.children, actions, { bold, italic, code, linked: true });
          return '<w:hyperlink r:id="' + id + '">' + label + '</w:hyperlink>';
        }
        return wordRuns(item.children, actions, {
          bold: bold || item.type === "bold", italic: italic || item.type === "italic",
          code: code || item.type === "code", linked
        });
      }
      const equation = item.type === "math" && !linked && wordEquation(item.text);
      if (equation) return equation;
      const props = (code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : "") +
        (bold ? "<w:b/>" : "") + (italic ? "<w:i/>" : "") +
        (linked ? '<w:color w:val="0563C1"/><w:u w:val="single"/>' : "");
      const text = item.type === "math" ? "$" + item.text + "$" : item.text;
      return '<w:r>' + (props ? '<w:rPr>' + props + '</w:rPr>' : "") +
        '<w:t xml:space="preserve">' + wordText(text) + '</w:t></w:r>';
    }).join("");
  }

  function wordTable(block, paragraph) {
    if (!block.rows.length) return "";
    const width = Math.floor(9360 / block.width);
    const borders = ["top", "left", "bottom", "right", "insideH", "insideV"]
      .map(edge => '<w:' + edge + ' w:val="single" w:sz="4" w:color="CBD5E1"/>').join("");
    const grid = '<w:tblGrid>' + ('<w:gridCol w:w="' + width + '"/>').repeat(block.width) + '</w:tblGrid>';
    const rows = block.rows.map((row, index) => {
      const cells = tableRow(block, row).map(cell => {
        const span = cell.colSpan > 1 ? '<w:gridSpan w:val="' + cell.colSpan + '"/>' : "";
        const merge = cell.continuation ? "<w:vMerge/>" : cell.rowSpan > 1 ? '<w:vMerge w:val="restart"/>' : "";
        const align = cellAlignment(block, cell);
        return '<w:tc><w:tcPr><w:tcW w:w="' + width * cell.colSpan + '" w:type="dxa"/>' + span + merge +
          '</w:tcPr>' + paragraph(cell.text, '<w:jc w:val="' + align + '"/>') + '</w:tc>';
      });
      const props = index < block.headerRows ? "<w:trPr><w:tblHeader/></w:trPr>" : "";
      return '<w:tr>' + props + cells.join("") + '</w:tr>';
    });
    return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' + borders +
      '</w:tblBorders></w:tblPr>' + grid + rows.join("") + '</w:tbl>';
  }

  function wordNumbering(lists) {
    const abstract = ["bullet", "decimal"].map((kind, id) => {
      const levels = Array.from({ length: 9 }, (_, level) => {
        const text = kind === "decimal" ? "%" + (level + 1) + "." : "•";
        return '<w:lvl w:ilvl="' + level + '"><w:start w:val="1"/><w:numFmt w:val="' + kind +
          '"/><w:lvlText w:val="' + text + '"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="' +
          (720 + level * 360) + '" w:hanging="360"/></w:pPr></w:lvl>';
      });
      return '<w:abstractNum w:abstractNumId="' + id + '"><w:multiLevelType w:val="multilevel"/>' +
        levels.join("") + '</w:abstractNum>';
    });
    const instances = [...lists.values()].map(({ id, type, level }) =>
      '<w:num w:numId="' + id + '"><w:abstractNumId w:val="' + (type === "number" ? 1 : 0) +
      '"/><w:lvlOverride w:ilvl="' + level + '"><w:startOverride w:val="1"/></w:lvlOverride></w:num>');
    return abstract.join("") + instances.join("");
  }

  function imageDimensions(bytes, mime) {
    if (mime === "image/png" && bytes.length >= 24) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return [view.getUint32(16), view.getUint32(20)];
    }
    if (mime === "image/jpeg") {
      for (let i = 2; i + 9 < bytes.length;) {
        if (bytes[i] !== 0xff) break;
        const marker = bytes[i + 1];
        const length = (bytes[i + 2] << 8) | bytes[i + 3];
        if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker)) return [(bytes[i + 7] << 8) | bytes[i + 8], (bytes[i + 5] << 8) | bytes[i + 6]];
        i += length + 2;
      }
    }
    return [640, 480];
  }

  function drawing(id, rid, width, height, name) {
    const scale = Math.min(1, 5000000 / Math.max(width, 1) / 9525);
    const cx = Math.round(width * 9525 * scale);
    const cy = Math.round(height * 9525 * scale);
    return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${xmlEscape(name)}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="${xmlEscape(name)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  }

  async function docx(blocks, zip, main) {
    const files = {};
    const body = boundedParts();
    const officeRelationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
    const relationships = [];
    function addRelationship(type, target, external = false) {
      const id = "rId" + (relationships.length + 1);
      relationships.push('<Relationship Id="' + id + '" Type="' + officeRelationships + type + '" Target="' +
        wordText(target) + '"' + (external ? ' TargetMode="External"' : "") + '/>');
      return id;
    }
    addRelationship("styles", "styles.xml");
    const footnotes = [];
    const actions = {
      addLink: url => addRelationship("hyperlink", url, true),
      addFootnote(items) {
        const id = footnotes.length + 1;
        footnotes.push('<w:footnote w:id="' + id + '"><w:p><w:r><w:rPr><w:vertAlign w:val="superscript"/>' +
          '</w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>' +
          wordRuns(items, {}) + '</w:p></w:footnote>');
        return id;
      }
    };
    function paragraph(text, properties = "") {
      return "<w:p>" + (properties ? "<w:pPr>" + properties + "</w:pPr>" : "") +
        wordRuns(parseInline(text), actions) + "</w:p>";
    }
    const styled = (text, style) => paragraph(text, '<w:pStyle w:val="' + style + '"/>');
    const imageTypes = new Set();
    const lists = new Map();
    let imageId = 1;
    for (const block of blocks) {
      if (block.type === "heading") body.push(styled(block.text, "Heading" + block.level));
      if (block.type === "abstract") body.push(styled("Abstract", "Heading1"));
      if (block.type === "styled") body.push(styled(block.text, block.style));
      if (block.type === "paragraph") body.push(paragraph(block.text));
      if (block.type === "listParagraph") {
        body.push(paragraph(block.text, '<w:ind w:left="' + (720 + block.level * 360) + '"/>'));
      }
      if (block.type === "table") body.push(wordTable(block, paragraph));
      if (block.type === "equation") {
        const equation = wordEquation(block.text);
        body.push(equation ? "<w:p><m:oMathPara>" + equation + "</m:oMathPara></w:p>" :
          paragraph("\\[" + block.text + "\\]"));
      }
      if (block.type === "list") {
        const key = block.listId || block.listType;
        const level = block.level ?? 0;
        if (!lists.has(key)) lists.set(key, { id: lists.size + 1, type: block.listType, level });
        const { id } = lists.get(key);
        body.push(paragraph(block.text, '<w:numPr><w:ilvl w:val="' + level + '"/><w:numId w:val="' + id + '"/></w:numPr>'));
      }
      if (block.type === "image") {
        const image = await imageData(zip, main, block.path);
        if (image && image.mime !== "image/gif") {
          const ext = image.mime === "image/png" ? "png" : "jpg";
          const file = "image" + imageId + "." + ext;
          files["word/media/" + file] = image.bytes;
          const rid = addRelationship("image", "media/" + file);
          imageTypes.add(ext);
          body.push(drawing(imageId, rid, ...imageDimensions(image.bytes, image.mime), file));
          imageId++;
        } else body.push(paragraph("[Image: " + block.text + "]"));
      }
    }
    if (lists.size) {
      addRelationship("numbering", "numbering.xml");
      files["word/numbering.xml"] = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        wordNumbering(lists) + '</w:numbering>';
    }
    const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
    if (footnotes.length) {
      addRelationship("footnotes", "footnotes.xml");
      files["word/footnotes.xml"] = '<?xml version="1.0" encoding="UTF-8"?><w:footnotes ' + ns + '>' +
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
        '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
        footnotes.join("") + '</w:footnotes>';
    }
    files["word/document.xml"] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${ns}><w:body>${body.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
    const headingStyles = [1, 2, 3, 4, 5].map(level =>
      '<w:style w:type="paragraph" w:styleId="Heading' + level + '"><w:name w:val="heading ' + level +
      '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/>' +
      '<w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="' + (level - 1) +
      '"/></w:pPr><w:rPr><w:b/><w:sz w:val="' + (36 - level * 4) + '"/></w:rPr></w:style>');
    files["word/styles.xml"] = '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>' +
      '<w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>' +
      headingStyles.join("") +
      '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>' +
      '<w:qFormat/><w:pPr><w:keepNext/><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:sz w:val="44"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/>' +
      '<w:qFormat/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:sz w:val="26"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/><w:basedOn w:val="Normal"/>' +
      '<w:rPr><w:i/><w:sz w:val="20"/></w:rPr></w:style></w:styles>';
    files["word/_rels/document.xml.rels"] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join("")}</Relationships>`;
    files["_rels/.rels"] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
    files["[Content_Types].xml"] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...imageTypes].map(ext => `<Default Extension="${ext}" ContentType="image/${ext === "jpg" ? "jpeg" : ext}"/>`).join("")}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${lists.size ? '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' : ""}${footnotes.length ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ""}</Types>`;
    return writeZip(files, maxExportBytes);
  }

  root.TeXportExports = { markdown, html, docx, imageData };
  if (typeof module !== "undefined") module.exports = root.TeXportExports;
})(globalThis);
