#!/usr/bin/env node
/**
 * Compiles the committed ad/tracker filter lists into the browser's embedded
 * ruleset.
 *
 *   node browser/tools/adblock.mjs
 *
 * Input is the vendored snapshot under `browser/adblock/lists/` (EasyList and
 * EasyPrivacy, network filters only; cosmetic and scriptlet rules are dropped
 * because the browser blocks requests, not page elements). Output is
 * `browser/overlay/src/hook/browser/adblock/adblock_rules.generated.cc`: one
 * gzip+base64 blob the browser process decompresses once on first use, plus the
 * list versions for diagnostics. Generated, not committed — `build.mjs` runs
 * this before ninja, the same way it refreshes the dock bundle and greeting.
 *
 * The binary format is the one `adblock_engine.cc` reads (keep them in step):
 *
 *   header (40 bytes, little endian)
 *     char magic[4] = "HKAB"; u16 version = 1; u16 reserved;
 *     u32 host_count; u32 keyword_count; u32 rule_count; u32 pool_size;
 *     u32 host_table_offset; u32 keyword_table_offset;
 *     u32 rule_table_offset; u32 pool_offset;
 *   HostEntry[host_count]     16 bytes, sorted by name:
 *     u32 name_off; u32 name_len; u32 rule_start; u32 rule_count;
 *   KeywordEntry[kw_count]    16 bytes, sorted by keyword:
 *     u32 kw_off; u32 kw_len; u32 rule_start; u32 rule_count;
 *   Rule[rule_count]          16 bytes:
 *     u32 pattern_off; u32 domain_off; u16 pattern_len; u16 domain_len;
 *     u16 type_mask; u8 flags; u8 reserved;
 *   pool                      UTF-8 strings referenced above.
 *
 * Host rules are `||host^tail`: the entry is the host suffix to look up and
 * `tail` (often empty) is matched against the URL from just after the host.
 * Generic rules are indexed by their longest alphanumeric token and matched
 * against the whole URL (token-exact lookup; see the commit message / docs).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const browserDir = join(here, "..");
const listsDir = join(browserDir, "adblock", "lists");
const outFile = join(
  browserDir,
  "overlay",
  "src",
  "hook",
  "browser",
  "adblock",
  "adblock_rules.generated.cc",
);

const LISTS = ["easylist.txt", "easyprivacy.txt"];

// Keep in step with kType* in adblock_engine.h.
const TYPE_BITS = {
  script: 1 << 0,
  image: 1 << 1,
  stylesheet: 1 << 2,
  font: 1 << 3,
  media: 1 << 4,
  object: 1 << 5,
  xmlhttprequest: 1 << 6,
  subdocument: 1 << 7,
  ping: 1 << 8,
  websocket: 1 << 9,
  other: 1 << 10,
};
const ALL_TYPES = (1 << 11) - 1;

const TYPE_OPTIONS = {
  script: "script",
  image: "image",
  stylesheet: "stylesheet",
  css: "stylesheet",
  font: "font",
  media: "media",
  object: "object",
  xmlhttprequest: "xmlhttprequest",
  xhr: "xmlhttprequest",
  subdocument: "subdocument",
  frame: "subdocument",
  ping: "ping",
  beacon: "ping",
  websocket: "websocket",
  other: "other",
};

// Rules using these are not about network blocking, or are a different
// control flow (popups) we do not implement; drop the whole rule.
const SKIP_OPTIONS = new Set([
  "popup",
  "generichide",
  "ghide",
  "elemhide",
  "ehide",
  "specifichide",
  "shide",
  "badfilter",
]);

// Rule flags: keep in step with kRule* in adblock_engine.h.
const RULE_EXCEPTION = 1 << 0;
const RULE_THIRD_PARTY = 1 << 1;
const RULE_FIRST_PARTY = 1 << 2;
const RULE_MATCH_CASE = 1 << 3;
const RULE_PREFIX_ANCHOR = 1 << 4;
const RULE_SUFFIX_ANCHOR = 1 << 5;

// Never choose these as a generic rule's lookup keyword: they are in nearly
// every URL, so a bucket under one would be checked for almost every request.
const COMMON_KEYWORDS = new Set(["http", "https", "www"]);

const stats = {
  lines: 0,
  cosmetic: 0,
  network: 0,
  skippedOptions: 0,
  skippedDocumentOnly: 0,
  skippedPattern: 0,
  skippedKeyword: 0,
  hostRules: 0,
  genericRules: 0,
};

/** @param {string} line @returns {{host: string, tail: string}|null} */
function splitHostRule(body) {
  const match = /^[A-Za-z0-9._-]+/.exec(body);
  if (!match) return null;
  return { host: match[0].toLowerCase(), tail: body.slice(match[0].length) };
}

function parseOptions(text) {
  const parts = text.split(",").filter((part) => part.length > 0);
  if (parts.length === 0) return { ok: false };

  let typeInclude = 0;
  let typeExclude = 0;
  let sawTypeInclude = false;
  let party = ""; // "", "third" or "first"
  let domains = "";
  let matchCase = false;

  for (const raw of parts) {
    const option = raw.toLowerCase();
    if (option === "domain=" || option.startsWith("domain=")) {
      if (!option.startsWith("domain=") || domains) return { ok: false };
      domains = option.slice("domain=".length);
      if (!domains) return { ok: false };
      continue;
    }
    if (option === "match-case") {
      matchCase = true;
      continue;
    }
    if (option === "important") {
      // Exceptions do not override important rules in uBlock; with only ten in
      // the lists, treating it as a normal block is not worth a second pass.
      continue;
    }
    if (SKIP_OPTIONS.has(option)) return { ok: false };

    const negative = option.startsWith("~");
    const name = negative ? option.slice(1) : option;

    if (TYPE_OPTIONS[name]) {
      const bit = TYPE_BITS[TYPE_OPTIONS[name]];
      if (negative) {
        typeExclude |= bit;
      } else {
        typeInclude |= bit;
        sawTypeInclude = true;
      }
      continue;
    }
    if (name === "document" || name === "doc") {
      // Main-frame documents are never filtered; a rule that names document is
      // still usable for its other types (if any), but `$document` alone is not.
      if (!negative) sawTypeInclude = true;
      continue;
    }
    if (name === "third-party" || name === "3p") {
      const want = negative ? "first" : "third";
      if (party && party !== want) return { ok: false };
      party = want;
      continue;
    }
    if (name === "first-party" || name === "1p") {
      const want = negative ? "third" : "first";
      if (party && party !== want) return { ok: false };
      party = want;
      continue;
    }
    // Any other option (redirect=, csp=, denyallow=, method=, ...) is not
    // implemented: skipping the rule is the conservative choice.
    return { ok: false };
  }

  let typeMask;
  if (sawTypeInclude) {
    typeMask = typeInclude & ~typeExclude;
    if (typeMask === 0) return { ok: false };
  } else {
    typeMask = ALL_TYPES & ~typeExclude;
  }
  if (typeMask === ALL_TYPES) typeMask = 0; // 0 means every subresource type.
  return { ok: true, typeMask, party, domains, matchCase };
}

function keywordFor(pattern) {
  let best = "";
  for (const match of pattern.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const token = match[0];
    if (token.length < 2 || COMMON_KEYWORDS.has(token)) continue;
    if (token.length > best.length) best = token;
  }
  return best;
}

function compileRule(line) {
  stats.network++;
  const exception = line.startsWith("@@");
  let body = exception ? line.slice(2) : line;
  if (!body) return null;

  let optionsText = "";
  const dollar = body.lastIndexOf("$");
  if (dollar > 0) {
    optionsText = body.slice(dollar + 1);
    body = body.slice(0, dollar);
  }
  if (!body) return null;
  // A regex filter (/.../ or /.../$options) is not supported; treat it as one
  // of the unknown options rather than a pattern that could misfire.
  if (body.length > 1 && body.startsWith("/") && body.endsWith("/")) {
    stats.skippedPattern++;
    return null;
  }

  let options = { ok: true, typeMask: 0, party: "", domains: "", matchCase: false };
  if (optionsText) {
    options = parseOptions(optionsText);
    if (!options.ok) {
      stats.skippedOptions++;
      return null;
    }
  }

  let flags = 0;
  if (exception) flags |= RULE_EXCEPTION;
  if (options.party === "third") flags |= RULE_THIRD_PARTY;
  if (options.party === "first") flags |= RULE_FIRST_PARTY;
  if (options.matchCase) flags |= RULE_MATCH_CASE;

  if (body.startsWith("||")) {
    const hostRule = splitHostRule(body.slice(2));
    if (!hostRule || !hostRule.host || hostRule.host.length > 253) {
      stats.skippedPattern++;
      return null;
    }
    let tail = hostRule.tail;
    if (tail.endsWith("|")) {
      flags |= RULE_SUFFIX_ANCHOR;
      tail = tail.slice(0, -1);
    }
    if (tail === "^") tail = "";
    // Pure `||host` and `||host^`: the request host matching the entry is
    // already boundary-checked by suffix lookup, so there is nothing left to
    // match against the URL.
    if (tail && !options.matchCase) tail = tail.toLowerCase();
    return {
      host: hostRule.host,
      pattern: tail,
      typeMask: options.typeMask,
      domains: options.domains,
      flags,
    };
  }

  let pattern = body;
  if (pattern.startsWith("|")) {
    flags |= RULE_PREFIX_ANCHOR;
    pattern = pattern.slice(1);
  }
  if (pattern.endsWith("|")) {
    flags |= RULE_SUFFIX_ANCHOR;
    pattern = pattern.slice(0, -1);
  }
  if (!pattern) {
    stats.skippedPattern++;
    return null;
  }
  const keyword = keywordFor(pattern);
  if (!keyword) {
    stats.skippedKeyword++;
    return null;
  }
  if (!options.matchCase) pattern = pattern.toLowerCase();
  return {
    keyword,
    pattern,
    typeMask: options.typeMask,
    domains: options.domains,
    flags,
  };
}

function main() {
  if (!existsSync(listsDir)) {
    console.error(`adblock: missing ${listsDir}`);
    process.exit(1);
  }

  /** @type {Map<string, object[]>} */
  const hostRules = new Map();
  /** @type {Map<string, object[]>} */
  const keywordRules = new Map();
  const versions = [];

  for (const file of LISTS) {
    const path = join(listsDir, file);
    if (!existsSync(path)) {
      console.error(`adblock: missing filter list ${path}`);
      process.exit(1);
    }
    const text = readFileSync(path, "utf8");
    let title = file;
    let version = "";
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/^\uFEFF/, "");
      if (!line) continue;
      if (line.startsWith("! Title:")) {
        title = line.slice("! Title:".length).trim();
        continue;
      }
      if (line.startsWith("! Version:")) {
        version = line.slice("! Version:".length).trim();
        continue;
      }
      if (line.startsWith("!") || line.startsWith("[")) continue;
      stats.lines++;
      if (/#[@?$%]*#/.test(line)) {
        stats.cosmetic++;
        continue;
      }
      const rule = compileRule(line);
      if (!rule) continue;
      const bucketMap = rule.host ? hostRules : keywordRules;
      const key = rule.host ?? rule.keyword;
      if (!bucketMap.has(key)) bucketMap.set(key, []);
      bucketMap.get(key).push(rule);
      if (rule.host) stats.hostRules++;
      else stats.genericRules++;
    }
    versions.push(version ? `${title} ${version}` : title);
  }

  const hostEntries = [...hostRules.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const keywordEntries = [...keywordRules.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  // Intern all strings into one flat UTF-8 pool.
  const poolParts = [];
  let poolLength = 0;
  const interned = new Map();
  function intern(value) {
    if (!value) return { off: 0, len: 0 };
    const found = interned.get(value);
    if (found) return found;
    const bytes = Buffer.from(value, "utf8");
    const entry = { off: poolLength, len: bytes.length };
    interned.set(value, entry);
    poolParts.push(bytes);
    poolLength += bytes.length;
    return entry;
  }

  const ruleRows = [];
  function addRules(rules) {
    const start = ruleRows.length;
    for (const rule of rules) {
      const pattern = intern(rule.pattern);
      const domains = intern(rule.domains);
      ruleRows.push({ pattern, domains, typeMask: rule.typeMask, flags: rule.flags });
    }
    return { start, count: ruleRows.length - start };
  }

  const hostRows = hostEntries.map(([host, rules]) => {
    const name = intern(host);
    const range = addRules(rules);
    return { name, range };
  });
  const keywordRows = keywordEntries.map(([keyword, rules]) => {
    const name = intern(keyword);
    const range = addRules(rules);
    return { name, range };
  });

  const ruleCount = ruleRows.length;
  const hostCount = hostRows.length;
  const keywordCount = keywordRows.length;
  const headerSize = 40;
  const hostTableOffset = headerSize;
  const keywordTableOffset = hostTableOffset + hostCount * 16;
  const ruleTableOffset = keywordTableOffset + keywordCount * 16;
  const poolOffset = ruleTableOffset + ruleCount * 16;
  const total = poolOffset + poolLength;
  const raw = Buffer.alloc(total);

  raw.write("HKAB", 0, "ascii");
  raw.writeUInt16LE(1, 4);
  raw.writeUInt16LE(0, 6);
  raw.writeUInt32LE(hostCount, 8);
  raw.writeUInt32LE(keywordCount, 12);
  raw.writeUInt32LE(ruleCount, 16);
  raw.writeUInt32LE(poolLength, 20);
  raw.writeUInt32LE(hostTableOffset, 24);
  raw.writeUInt32LE(keywordTableOffset, 28);
  raw.writeUInt32LE(ruleTableOffset, 32);
  raw.writeUInt32LE(poolOffset, 36);

  let at = hostTableOffset;
  for (const row of hostRows) {
    raw.writeUInt32LE(row.name.off, at);
    raw.writeUInt32LE(row.name.len, at + 4);
    raw.writeUInt32LE(row.range.start, at + 8);
    raw.writeUInt32LE(row.range.count, at + 12);
    at += 16;
  }
  at = keywordTableOffset;
  for (const row of keywordRows) {
    raw.writeUInt32LE(row.name.off, at);
    raw.writeUInt32LE(row.name.len, at + 4);
    raw.writeUInt32LE(row.range.start, at + 8);
    raw.writeUInt32LE(row.range.count, at + 12);
    at += 16;
  }
  at = ruleTableOffset;
  for (const row of ruleRows) {
    raw.writeUInt32LE(row.pattern.off, at);
    raw.writeUInt32LE(row.domains.off, at + 4);
    raw.writeUInt16LE(row.pattern.len, at + 8);
    raw.writeUInt16LE(row.domains.len, at + 10);
    raw.writeUInt16LE(row.typeMask, at + 12);
    raw.writeUInt8(row.flags, at + 14);
    raw.writeUInt8(0, at + 15);
    at += 16;
  }
  let poolAt = poolOffset;
  for (const part of poolParts) {
    part.copy(raw, poolAt);
    poolAt += part.length;
  }

  const compressed = gzipSync(raw, { level: 9 });
  const base64 = compressed.toString("base64");
  const versionText = versions.join(" + ");
  const escape = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  const chunks = [];
  for (let i = 0; i < base64.length; i += 16000) chunks.push(base64.slice(i, i + 16000));
  const generated = `// Generated by browser/tools/adblock.mjs from browser/adblock/lists/. Do not edit.
#include "hook/browser/adblock/adblock_rules.h"

namespace hook::adblock {

const char kRulesVersion[] = "${escape(versionText)}";

const size_t kRulesGzipBase64Length = ${base64.length};

const char kRulesGzipBase64[] =
${chunks.map((chunk) => `    "${chunk}"`).join("\n")};

}  // namespace hook::adblock
`;

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, generated);

  const kb = (value) => `${(value / 1024).toFixed(0)} KB`;
  console.log(
    `adblock: ${ruleCount} rules (${hostCount} hosts, ${keywordCount} keywords; ` +
      `${stats.hostRules} host / ${stats.genericRules} generic) → ` +
      `${kb(raw.length)} raw, ${kb(compressed.length)} gzip, ${kb(base64.length)} base64`,
  );
  console.log(
    `adblock: dropped ${stats.skippedOptions} option rules, ${stats.skippedDocumentOnly} document-only, ` +
      `${stats.skippedPattern} patterns, ${stats.skippedKeyword} keywordless, ${stats.cosmetic} cosmetic`,
  );
  console.log(`adblock: ${versionText}`);
}

main();
