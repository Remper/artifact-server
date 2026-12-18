/**
 * Run inside the artifact's srcdoc sandbox, after `installFragmentLinks`.
 *
 * A link to another file of the same version would replace this document with
 * a bare page on the content host: Review would still name the old file, and
 * comments would have nothing to attach to. Report the click instead, so
 * Review selects that file the way its Files list does.
 *
 * The injected base is this document's own content URL. Its fragment, when it
 * has one, is where the link that opened this file pointed.
 *
 * This function is serialized into an inline script and must be self-contained.
 */
export function installBundleLinks(): void {
  const base = document.querySelector("base")?.href;
  if (base === undefined) return;
  const own = new URL(base);
  if (own.hash !== "") {
    window.location.replace(new URL(own.hash, document.URL).href);
  }
  window.addEventListener("click", (event: MouseEvent): void => {
    if (
      event.defaultPrevented || event.button !== 0 || event.altKey
      || event.ctrlKey || event.metaKey || event.shiftKey
    ) return;
    // Read attributes, not properties: an SVG link has no string `href`.
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    const href = link?.getAttribute("href") ?? link?.getAttribute("xlink:href");
    if (link === null || href === null || href === undefined) return;
    if (link.hasAttribute("download")) return;
    const frame = link.getAttribute("target")
      ?? document.querySelector("base[target]")?.getAttribute("target")
      ?? "";
    if (frame !== "" && frame.toLowerCase() !== "_self") return;
    let destination: URL;
    let target: string;
    try {
      destination = new URL(href, own);
      target = decodeURIComponent(destination.pathname);
    } catch {
      return;
    }
    if (destination.origin !== own.origin) return;
    event.preventDefault();
    // Decoded, because the two may escape the same name differently.
    if (target === decodeURIComponent(own.pathname)) {
      window.location.href = new URL(destination.hash || "#", document.URL).href;
      return;
    }
    window.parent.postMessage({
      fragment: destination.hash,
      kind: "path",
      // "/" is the version's entry file; a manifest path has no leading slash.
      target: target === "/" ? target : target.slice(1),
      type: "as-markdown-link",
    }, "*");
  });
}
