/* Shared, side-effect-free URL handling for the popup and its tests. */
function getProjectFromUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (
    !["https://overleaf.com", "https://www.overleaf.com"].includes(url.origin) ||
    url.username || url.password
  ) {
    return null;
  }

  const match = /^\/project\/([A-Za-z0-9_-]{1,128})\/?$/.exec(url.pathname);
  if (!match) return null;

  const id = match[1];
  const origin = url.origin;
  return {
    id,
    sourceUrl: `${origin}/Project/${id}/download/zip`
  };
}

if (typeof module !== "undefined") {
  module.exports = { getProjectFromUrl };
}
