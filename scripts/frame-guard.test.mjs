// The clickjacking guard in index.html (security review 2026-12-19, M9), run
// against the three ways the page can be loaded. The guard is extracted from
// the page itself, so this tests the shipped code, not a copy.
//   node --test scripts/frame-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const m = /<style id="frameGuard">[^<]*<\/style>\s*<script>([\s\S]*?)<\/script>/.exec(html);
assert.ok(m, "frame guard <style> + <script> pair not found in index.html");
const guard = new Function("window", "document", m[1]);

function load({ framed, parentOrigin, topNavigationBlocked = false }) {
  const removed = [];
  const style = { parentNode: { removeChild: (el) => removed.push(el) } };
  const document = { getElementById: (id) => (id === "frameGuard" ? style : null) };
  const navigations = [];
  const self = { location: { origin: "https://travel.canadianmidwest.ca", href: "https://travel.canadianmidwest.ca/#x" } };
  let top = self;
  if (framed) {
    top = {
      get location() {
        if (parentOrigin !== self.location.origin) {
          // A cross-origin Location exposes replace() but nothing readable.
          return {
            get origin() { throw new Error("SecurityError: cross-origin"); },
            replace: (u) => { if (topNavigationBlocked) throw new Error("blocked"); navigations.push(u); },
          };
        }
        return { origin: parentOrigin, replace: (u) => navigations.push(u) };
      },
    };
  }
  const window = { self, top, location: self.location };
  guard(window, document);
  return { shown: removed.length === 1, navigations };
}

test("top-level load: the page is shown and nothing navigates", () => {
  const r = load({ framed: false });
  assert.equal(r.shown, true);
  assert.deepEqual(r.navigations, []);
});

test("framed by this same origin (MSAL silent renewal iframe): shown, no top navigation", () => {
  const r = load({ framed: true, parentOrigin: "https://travel.canadianmidwest.ca" });
  assert.equal(r.shown, true);
  assert.deepEqual(r.navigations, [], "busting out of MSAL's own frame would hijack the tab");
});

test("framed by another site: stays hidden and tries to take the top window", () => {
  const r = load({ framed: true, parentOrigin: "https://evil.example" });
  assert.equal(r.shown, false);
  assert.deepEqual(r.navigations, ["https://travel.canadianmidwest.ca/#x"]);
});

test("framed by another site that blocks top navigation: still hidden, no throw", () => {
  const r = load({ framed: true, parentOrigin: "https://evil.example", topNavigationBlocked: true });
  assert.equal(r.shown, false);
});

test("the guard's hide rule is in place before any script runs", () => {
  assert.match(html, /<style id="frameGuard">\s*html\s*\{\s*display:\s*none\s*!important;\s*\}\s*<\/style>/);
});
