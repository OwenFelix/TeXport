(function (root) {
  "use strict";

  const encoder = new TextEncoder();
  const blockSize = 512;

  function tarHeader(name, size, type) {
    const header = new Uint8Array(blockSize);
    header.set(encoder.encode(name), 0);
    header.set(encoder.encode("0000644\0"), 100);
    header.set(encoder.encode("0000000\0"), 108);
    header.set(encoder.encode("0000000\0"), 116);
    header.set(encoder.encode(size.toString(8).padStart(11, "0") + "\0"), 124);
    header.set(encoder.encode("00000000000\0"), 136);
    header.fill(32, 148, 156);
    header[156] = type.charCodeAt(0);
    header.set(encoder.encode("ustar\x0000"), 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(encoder.encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
    return header;
  }

  function tarArchive(files) {
    const parts = [];
    function add(name, data, type) {
      const size = data instanceof Blob ? data.size : data.length;
      parts.push(tarHeader(name, size, type), data);
      const remainder = size % blockSize;
      if (remainder) parts.push(new Uint8Array(blockSize - remainder));
    }

    for (const [index, [name, value]] of Object.entries(files).entries()) {
      const data = typeof value === "string" ? encoder.encode(value) : value;
      if (/^[\x20-\x7e]{1,100}$/.test(name)) {
        add(name, data, "0");
      } else {
        // PAX stores long and UTF-8 paths without truncating project names.
        const path = ` path=${name}\n`;
        const bytes = encoder.encode(path).length;
        let length = bytes + 1;
        while (length !== bytes + String(length).length) length = bytes + String(length).length;
        add(`PaxHeader-${index}`, encoder.encode(`${length}${path}`), "x");
        add(`Project-file-${index}`, data, "0");
      }
    }
    parts.push(new Uint8Array(blockSize * 2));
    return new Blob(parts, { type: "application/x-tar" });
  }

  async function createProjectArchive(files, format, signal) {
    for (const path of Object.keys(files)) {
      if (/[\\:\p{Cc}\p{Bidi_Control}]/u.test(path) ||
          path.split("/").some(part => !part || part === "." || part === "..")) {
        throw new Error("Unsafe backup archive path.");
      }
    }
    if (format === "zip") {
      return root.TeXportConverter.writeZipBlob(files, signal);
    }
    const tar = tarArchive(files);
    if (format === "tar.gz") {
      const compressed = tar.stream().pipeThrough(new CompressionStream("gzip"), { signal });
      return new Response(compressed, { headers: { "Content-Type": "application/gzip" } }).blob();
    }
    return tar;
  }

  root.createTeXportProjectArchive = createProjectArchive;
})(globalThis);
