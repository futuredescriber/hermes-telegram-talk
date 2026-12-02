#!/usr/bin/env node
// Scan the repository for strings that must never be published: home-directory paths, private
// network names, credential shapes, phone numbers and real email addresses. Zero dependencies.
//
//   node scripts/check-pii.mjs                 # scan the tree (git-tracked + untracked, not ignored)
//   PII_DENYLIST=~/private-terms.txt node scripts/check-pii.mjs
//
// PII_DENYLIST names a local file (never committed) with one case-insensitive term per line;
// blank lines and lines starting with # are skipped. Hits print as file:line with the match masked
// to its first three characters. Exit 1 on any hit.
//
// Some patterns are assembled from pieces so this file does not match itself.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules"]);
const ALLOWED_EMAILS = [/@example\.(com|org|net)$/i, /@users\.noreply\.github\.com$/i, /^noreply@anthropic\.com$/i];

const rules = [
  { name: "macOS home path", re: new RegExp("/" + "Users/(?!you/)", "g") },
  { name: "Linux home path", re: /\/home\/(?!you\/)[a-z_][a-z0-9_-]*\//g },
  { name: "private network name", re: new RegExp("\\.ts" + "\\.net\\b|tail" + "scale", "gi") },
  { name: "Telegram bot token", re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { name: "OpenAI-style key", re: new RegExp("s" + "k-[A-Za-z0-9]{20,}", "g") },
  { name: "AWS access key", re: new RegExp("AK" + "IA[0-9A-Z]{16}", "g") },
  { name: "private key", re: new RegExp("-----BEGIN" + " .*PRIVATE KEY", "g") },
  {
    name: "phone number",
    re: /\(?\b[2-9]\d{2}\)?[-. ]\d{3}[-. ]\d{4}\b/g,
    allow: (m) => /^\(?\d{3}\)?[-. ]555[-. ]/.test(m),
  },
  {
    name: "email address",
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    allow: (m) => ALLOWED_EMAILS.some((ok) => ok.test(m)),
  },
];

function loadDenylist() {
  const file = process.env.PII_DENYLIST;
  if (!file) return [];
  const expanded = file.startsWith("~/") ? path.join(process.env.HOME ?? "", file.slice(2)) : file;
  return readFileSync(expanded, "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((term) => term.toLowerCase());
}

function listFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(rel);
        else if (entry.isFile()) files.push(rel);
      }
    };
    walk("");
    return files;
  }
}

const mask = (s) => `${s.slice(0, 3)}***`;

const denylist = loadDenylist();
const hits = [];
for (const rel of listFiles()) {
  if (rel.split("/").some((part) => SKIP_DIRS.has(part))) continue;
  const abs = path.join(root, rel);
  let buf;
  try {
    if (!statSync(abs).isFile()) continue;
    buf = readFileSync(abs);
  } catch {
    continue; // deleted but still in the index
  }
  if (buf.includes(0)) continue; // binary
  const lines = buf.toString("utf8").split(/\r?\n/u);
  lines.forEach((line, i) => {
    for (const rule of rules) {
      for (const m of line.matchAll(rule.re)) {
        if (rule.allow?.(m[0])) continue;
        hits.push(`${rel}:${i + 1}: ${rule.name}: ${mask(m[0])}`);
      }
    }
    const lower = line.toLowerCase();
    for (const term of denylist) {
      if (lower.includes(term)) hits.push(`${rel}:${i + 1}: deny-list term: ${mask(term)}`);
    }
  });
}

if (hits.length) {
  process.stderr.write(`check-pii: ${hits.length} hit(s)\n${hits.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`check-pii: clean (${denylist.length} private term(s) checked)\n`);
