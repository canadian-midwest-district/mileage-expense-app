// Basic checks for index.html: it must parse as HTML, and every inline
// <script> must be syntactically valid JavaScript. Future checks go beside this.
//   node scripts/check-index.mjs
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
let failed = false;
const fail = (m) => { console.error("FAIL " + m); failed = true; };

if (!/^\s*<!doctype html>/i.test(html)) fail("index.html does not start with <!DOCTYPE html>");

// Tag balance for the elements that matter most to a hand-edited single file.
for (const tag of ["html", "head", "body", "script", "style"]) {
  const open = (html.match(new RegExp(`<${tag}[\\s>]`, "gi")) || []).length;
  const close = (html.match(new RegExp(`</${tag}>`, "gi")) || []).length;
  if (open !== close) fail(`<${tag}> opened ${open}x but closed ${close}x`);
}

const dir = mkdtempSync(join(tmpdir(), "idx-"));
let i = 0, checked = 0;
for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  i++;
  const attrs = m[1];
  if (/\bsrc\s*=/i.test(attrs) || !m[2].trim()) continue;      // external or empty
  const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
  if (type && !/^(text|application)\/(javascript|ecmascript)$|^module$/i.test(type)) continue; // data blocks
  const file = join(dir, `script-${i}.${type === "module" ? "mjs" : "js"}`);
  writeFileSync(file, m[2]);
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  checked++;
  if (r.status !== 0) fail(`inline <script> #${i} has a syntax error:\n${r.stderr}`);
}
if (checked === 0) fail("no inline <script> found to check");

// ---- Security checks (2026-11: Quick Picks injection, javascript: links, CSP, SRI) ----

// Returns the source of `function <name>(...) { ... }` by brace matching, or null.
function functionBody(src, name) {
  const m = new RegExp(`function\\s+${name}\\s*\\(`).exec(src);
  if (!m) return null;
  const open = src.indexOf("{", src.indexOf(")", m.index));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(m.index, i + 1);
  }
  return null;
}

// Quick Picks (Receipt Category Quick Picks) are SharePoint list values. These
// renderers must write them as text. Fail if one assigns innerHTML from a template
// that interpolates a list field (label/icon/glCode/Title/Icon/GLCode/Category...)
// without an escape function around it.
const QUICK_PICK_RENDERERS = ["renderReceiptCategories", "renderReceiptOtherResults", "renderReceiptSelectedChip", "fillCategoryTile"];
const LIST_FIELD = /\b(label|icon|glCode|Title|Icon|GLCode|Category|category)\b/;
const ESCAPED = /^(?:reEsc|reconEsc|escapeHtml|escHtml)\(/;
for (const name of QUICK_PICK_RENDERERS) {
  const body = functionBody(html, name);
  if (!body) { fail(`Quick Picks renderer ${name}() not found - update scripts/check-index.mjs if it was renamed`); continue; }
  for (const stmt of body.matchAll(/\.innerHTML\s*\+?=\s*([^;]*(?:`[^`]*`[^;]*)*);/g)) {
    for (const ex of stmt[1].matchAll(/\$\{([^}]*)\}/g)) {
      const inner = ex[1].trim();
      if (LIST_FIELD.test(inner) && !ESCAPED.test(inner)) {
        fail(`${name}() assigns innerHTML with an unescaped list field \${${inner}} - use textContent or an escape function`);
      }
    }
  }
}

// href values built from list data must go through safeHttpsUrl (no javascript: links).
for (const m of html.matchAll(/href="\$\{reconEsc\((?!safeHttpsUrl\()[^"]*"/g)) {
  fail(`href built from list data without safeHttpsUrl(): ${m[0].slice(0, 80)}`);
}

// Content-Security-Policy: present, and every https origin the page names is allowed by it.
const cspTag = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i.exec(html);
if (!cspTag) {
  fail("index.html has no Content-Security-Policy <meta>");
} else {
  const csp = cspTag[1];
  if (/default-src\s+(?!'none')/.test(csp)) fail("CSP default-src must be 'none'");
  if (/script-src[^;]*https?:(?!\/\/alcdn\.msauth\.net)/.test(csp)) fail("CSP script-src names an origin other than the MSAL CDN");
  const body = html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i, "").replace(/<!--[\s\S]*?-->/g, "");
  for (const o of new Set([...body.matchAll(/https:\/\/[a-z0-9.-]+/gi)].map((m) => m[0].toLowerCase()))) {
    if (!csp.toLowerCase().includes(o)) fail(`page names ${o} but the CSP does not allow it`);
  }
}

// SRI on the MSAL script, and the pinned version must stay pinned.
const msal = /<script\b[^>]*src="https:\/\/alcdn\.msauth\.net\/browser\/(\d+\.\d+\.\d+)\/[^"]*"[^>]*>/i.exec(html);
if (!msal) fail("MSAL <script> from alcdn.msauth.net/browser/<exact version>/ not found");
else if (!/integrity="sha384-[A-Za-z0-9+/=]+"/.test(msal[0]) || !/crossorigin="anonymous"/.test(msal[0])) {
  fail("MSAL <script> needs integrity=sha384-... and crossorigin=anonymous");
}

// ---- Sign-in order and single token path (2026-11: redirect fallback) ----
// handleRedirectPromise must run before the first MSAL call that reads state, and every token
// acquisition goes through the one acquireToken() helper (silent -> pop-up -> redirect).
{
  const code = html.replace(/\/\/[^\n]*/g, "");
  const first = (re) => { const m = re.exec(code); return m ? m.index : -1; };
  const hrp = first(/\.handleRedirectPromise\(/);
  if (hrp < 0) fail("handleRedirectPromise() is never called");
  for (const re of [/\.getAllAccounts\(/, /\.acquireTokenSilent\(/, /\.acquireTokenPopup\(/, /\.loginPopup\(/, /\.loginRedirect\(/]) {
    const at = first(re);
    if (at >= 0 && at < hrp) fail(`${re} appears before handleRedirectPromise() - MSAL state must not be read before the redirect response is consumed`);
  }
  const count = (re) => (code.match(re) || []).length;
  if (count(/\.acquireTokenSilent\(/g) !== 1) fail("acquireTokenSilent must be called in exactly one place (the acquireToken helper)");
  if (count(/\.acquireTokenPopup\(/g) !== 1) fail("acquireTokenPopup must be called in exactly one place (the acquireToken helper)");
  if (count(/\.acquireTokenRedirect\(/g) !== 1) fail("acquireTokenRedirect must be called in exactly one place");
  if (!/<signin-logic>/.test(html) || !/<\/signin-logic>/.test(html)) fail("signin-logic markers missing (scripts/signin-logic.test.mjs extracts that block)");
}

// ---- M9 (security review 2026-12-19): token cache, framing, raw list values ----
{
  // MSAL keeps its tokens (Sites.ReadWrite.All) in sessionStorage, never localStorage.
  const cache = /cacheLocation:\s*'([^']+)'/.exec(html);
  if (!cache) fail("MSAL cacheLocation not found");
  else if (cache[1] !== "sessionStorage") fail(`MSAL cacheLocation is '${cache[1]}' - must be 'sessionStorage'`);

  // The frame guard hides the page by default and must run before anything else loads.
  const guard = html.indexOf('<style id="frameGuard">');
  const msalAt = html.search(/<script\b[^>]*src="https:\/\/alcdn\.msauth\.net/i);
  if (guard < 0) fail('frame guard <style id="frameGuard"> missing');
  else if (msalAt >= 0 && guard > msalAt) fail("frame guard must come before the MSAL <script>");
  if (!/window\.top\s*!==\s*window\.self/.test(html)) fail("frame guard no longer compares window.top with window.self");
  if (!/sameOriginParent/.test(html)) fail("frame guard must exempt a same-origin parent (MSAL silent renewal frame)");

  // Church names come from a SharePoint list: no markup, no inline handlers.
  for (const name of ["renderChurchList", "renderChurchTags"]) {
    const body = functionBody(html, name);
    if (!body) { fail(`${name}() not found - update scripts/check-index.mjs if it was renamed`); continue; }
    if (/\$\{\s*name\s*\}/.test(body)) fail(`${name}() interpolates a church name into a template`);
    if (/on(change|click)\s*=\s*["'`]/i.test(body)) fail(`${name}() builds an inline event handler from list data`);
  }

  // A list value used in a class attribute goes through cssToken().
  if (/class="[^"]*status-\$\{(?!cssToken\()/.test(html)) fail("status-${...} class built from list data without cssToken()");
}

if (failed) process.exit(1);
console.log(`index.html OK (${checked} inline script(s) syntax-checked)`);
