// Fails if the built index.html holds anything the CSP blocks (D83: `default-src 'self'`,
// no inline script or style). Run after `npm run build`; CI runs it in the web job.
// Plain Node, no dependency: the built page is small and Vite writes it predictably.
import { readFileSync } from "node:fs";

const html = readFileSync("dist/index.html", "utf8"); // npm runs scripts from web/
const problems = [];
for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  if (!/\bsrc=/i.test(attributes) || body.trim() !== "") problems.push("an inline <script>");
}
if (/<style\b/i.test(html)) problems.push("a <style> element");
if (/\sstyle=/i.test(html)) problems.push("a style= attribute");
if (/\son[a-z]+=/i.test(html)) problems.push("an inline event handler (on...=)");
if (/(src|href)=["']?(https?:)?\/\//i.test(html)) problems.push("a file from another origin");

if (problems.length > 0) {
  console.error(`dist/index.html breaks the CSP: ${problems.join(", ")}.`);
  process.exit(1);
}
console.log("dist/index.html: no inline script or style, nothing from another origin (CSP ok).");
