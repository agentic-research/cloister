// The path-suffix a lease signs in the URL's place, as interlace-spec
// 0.2.0-draft URL-CANONICALIZATION.md §5 derives it (its §3.3, in its order).
// The gateway signs and verifies interlace-spec 0.1.0's bytes, over the whole
// URL, and ships no code for this one, so the draft's rule runs here, and
// test/spec/interlace-url-canonicalization.test.ts holds it to the draft's
// vectors.

/** RFC 3986 §3.3's characters of a path: `pchar`, and the `/` between two segments. A `%` starts a triplet. */
const PATH = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/;

/** RFC 3986 §3.4's characters of a query: a path's, and `?`. */
const QUERY = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;

/** RFC 3986 §2.3. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/** §3.3.3 step 1: a triplet that names an unreserved character is that character, and any other has upper-case digits. */
function triplets(text: string): string {
  return text.replace(/%[0-9A-Fa-f]{2}/g, (triplet) => {
    const named = String.fromCharCode(Number.parseInt(triplet.slice(1), 16));
    return UNRESERVED.test(named) ? named : triplet.toUpperCase();
  });
}

/** §3.3.3: the normal form of a path. */
function normalPath(path: string): string {
  const taken: string[] = [];
  for (const segment of triplets(path).slice(1).split("/")) {
    if (segment === "..") { taken.pop(); }
    else if (segment !== ".") { taken.push(segment); }
  }
  return `/${taken.filter((segment) => segment !== "").join("/")}`;
}

/** §3.3.5: the normal form of a query. Its names are ASCII here, so their order as text is their bytes'. */
function normalQuery(query: string): string {
  return triplets(query).replaceAll("'", "%27").split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const end = pair.indexOf("=");
      return end === -1 ? { name: pair, value: "" } : { name: pair.slice(0, end), value: pair.slice(end + 1) };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name, value }) => `${name}=${value}`)
    .join("&");
}

/** Whether `text` may be a side's prefix (§3.3.1): empty, or a path in its normal form other than `/`. */
export function isPrefix(text: string): boolean {
  return text === "" || (text !== "/" && PATH.test(text) && normalPath(text) === text);
}

/** The request target a request for `url` carries (§3.3.2): what follows its authority, as written. */
export function requestTarget(url: string): string {
  const target = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^#]*)/i.exec(url)?.[1];
  if (target === undefined) { throw new RangeError("a request target is read from an absolute URL with a path"); }
  return target;
}

/**
 * The path-suffix of request target `target` for a side whose requests carry
 * `prefix` (§3.3), or undefined where it has none: it is no path and query of
 * RFC 3986's, or its path is not beneath the prefix.
 */
export function pathSuffix(target: string, prefix: string): string | undefined {
  if (!isPrefix(prefix)) { throw new RangeError("a prefix is empty or a path in its normal form"); }
  const end = target.indexOf("?");
  const path = end === -1 ? target : target.slice(0, end);
  const query = end === -1 ? "" : target.slice(end + 1);
  if (!PATH.test(path) || !QUERY.test(query)) { return undefined; }

  const whole = normalPath(path);
  if (whole !== prefix && prefix !== "" && !whole.startsWith(`${prefix}/`)) { return undefined; }
  const beneath = whole.slice(prefix.length) || "/";
  const canonical = normalQuery(query);
  return canonical === "" ? beneath : `${beneath}?${canonical}`;
}
