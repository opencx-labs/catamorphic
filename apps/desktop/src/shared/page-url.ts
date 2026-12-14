/**
 * Whether two addresses show the same page: the fragment and a trailing
 * slash do not make another one. The bookmark star and switching to a
 * page's open tab both ask.
 */
export function samePage(a: string, b: string): boolean {
  return pageKey(a) === pageKey(b);
}

function pageKey(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.href.replace(/\/$/, "");
  } catch {
    return raw.replace(/\/$/, "");
  }
}

/**
 * The address a sidebar's field shows at rest, as Arc's does: the site,
 * without its scheme or "www.", and the full address once it is focused.
 * Anything that is not a web page (a file, Work's own pages) shows whole.
 */
export function siteAddress(url: string): string {
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url.replace(/^https?:\/\/(www\.)?/, "");
  }
}
