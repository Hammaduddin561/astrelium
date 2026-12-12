/**
 * Astrelium Memory Layer — ported from Mithril Memory OS ideas.
 * Local, revision/hash-pinned source memory for one approved workspace.
 * Evidence is inspectable; stale hashes are hidden by default.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SCHEMA_VERSION = 1;
const STATE_DIRECTORY = '.astrelium-memory';
const INDEX_FILENAME = 'index.json';
const MAX_FILE_BYTES = 1_000_000;

const IGNORED_DIRECTORIES = new Set([
  '.git',
  STATE_DIRECTORY,
  '.mithril-memory',
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
  '.turbo'
]);

const SECRET_FILENAMES = new Set(['.env', '.npmrc', '.pypirc', 'credentials', 'credentials.json']);
const SECRET_SUFFIXES = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx']);
const TOKEN_PATTERN = /[A-Za-z_][A-Za-z0-9_]{1,}/g;

const LANGUAGES = {
  '.py': 'python',
  '.js': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript-react',
  '.jsx': 'javascript-react',
  '.java': 'java',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c-header',
  '.cpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.md': 'markdown',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.sql': 'sql',
  '.sh': 'shell',
  '.ps1': 'powershell'
};

const CONCEPT_FAMILIES = {
  authentication: ['auth', 'authenticate', 'authentication', 'authorize', 'credential', 'login', 'signin', 'token'],
  validation: ['assert', 'check', 'ensure', 'guard', 'valid', 'validate', 'verify'],
  error_handling: ['catch', 'error', 'exception', 'fail', 'raise', 'retry', 'throw'],
  storage: ['cache', 'database', 'file', 'memory', 'persist', 'repository', 'storage', 'store'],
  networking: ['api', 'client', 'http', 'network', 'request', 'response', 'server'],
  parsing: ['decode', 'encode', 'json', 'parse', 'serialize', 'tokenize'],
  testing: ['benchmark', 'fixture', 'mock', 'pytest', 'test', 'unittest'],
  configuration: ['config', 'configuration', 'environment', 'option', 'setting'],
  security: ['encrypt', 'permission', 'policy', 'private', 'secret', 'secure'],
  concurrency: ['async', 'await', 'concurrent', 'lock', 'parallel', 'queue', 'thread']
};

function utcNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isSecretPath(filePath) {
  const name = path.basename(filePath).toLowerCase();
  const ext = path.extname(filePath).toLowerCase();
  return SECRET_FILENAMES.has(name) || name.startsWith('.env.') || SECRET_SUFFIXES.has(ext);
}

function isBinary(buf) {
  return buf.subarray(0, 8192).includes(0);
}

function termCounts(text) {
  const counts = Object.create(null);
  const tokens = String(text || '').match(TOKEN_PATTERN) || [];
  for (const token of tokens) {
    const lowered = token.toLowerCase();
    counts[lowered] = (counts[lowered] || 0) + 1;
    const expanded = token.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
    for (const part of expanded.split(/\s+/)) {
      const p = part.toLowerCase();
      if (p && p !== lowered) counts[p] = (counts[p] || 0) + 1;
    }
  }
  return counts;
}

function conceptCounts(text) {
  const terms = termCounts(text);
  const counts = Object.create(null);
  for (const [concept, family] of Object.entries(CONCEPT_FAMILIES)) {
    let n = 0;
    for (const t of family) n += terms[t] || 0;
    if (n) counts[concept] = n;
  }
  return counts;
}

function semanticOverlap(recordConcepts, queryConcepts) {
  const shared = Object.keys(recordConcepts || {}).filter((k) => queryConcepts[k]);
  if (!shared.length) return { score: 0, concepts: [] };
  const score = Math.min(3, shared.length);
  return { score, concepts: shared };
}

function lexicalScore(record, queryTerms, documentFrequency, totalRecords) {
  const terms = record.terms || {};
  const documentLength = Math.max(Object.values(terms).reduce((a, b) => a + b, 0), 1);
  let score = 0;
  const matched = new Set();
  const pathTerms = new Set(Object.keys(termCounts(record.path || '')));
  for (const [term, queryCount] of Object.entries(queryTerms)) {
    const count = terms[term] || 0;
    if (!count) continue;
    const idf = Math.log((totalRecords + 1) / ((documentFrequency[term] || 0) + 1)) + 1;
    score += queryCount * (count / Math.sqrt(documentLength)) * idf;
    if (pathTerms.has(term)) score += 1.5;
    matched.add(term);
  }
  return { score, matched };
}

function hybridScore(record, queryTerms, queryConcepts, documentFrequency, totalRecords) {
  const lex = lexicalScore(record, queryTerms, documentFrequency, totalRecords);
  const concepts = record.concepts && typeof record.concepts === 'object'
    ? record.concepts
    : conceptCounts(Object.keys(record.terms || {}).join(' '));
  const sem = semanticOverlap(concepts, queryConcepts);
  for (const c of sem.concepts) lex.matched.add(`concept:${c}`);
  return { score: lex.score + 0.65 * sem.score, matched: lex.matched };
}

function chunkSource(relativePath, text) {
  const lines = text.split(/\r?\n/);
  const chunks = [];
  const window = 40;
  const step = 30;
  if (!lines.length) {
    return [{
      name: path.basename(relativePath),
      kind: 'file',
      start_line: 1,
      end_line: 1,
      terms: {},
      concepts: {},
      calls: []
    }];
  }
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + window);
    const slice = lines.slice(start, end).join('\n');
    const name = `${path.basename(relativePath)}:${start + 1}-${end}`;
    const terms = termCounts(slice);
    chunks.push({
      name,
      kind: 'span',
      start_line: start + 1,
      end_line: end,
      terms,
      concepts: conceptCounts(slice),
      calls: []
    });
    if (end >= lines.length) break;
  }
  return chunks;
}

class MemoryIndex {
  constructor(repository) {
    this.repository = path.resolve(repository);
    this.stateDir = path.join(this.repository, STATE_DIRECTORY);
    this.indexPath = path.join(this.stateDir, INDEX_FILENAME);
  }

  initialise() {
    if (!fs.existsSync(this.repository) || !fs.statSync(this.repository).isDirectory()) {
      throw new Error(`Repository does not exist: ${this.repository}`);
    }
    fs.mkdirSync(this.stateDir, { recursive: true });
    if (fs.existsSync(this.indexPath)) return this.load();
    const index = {
      schema_version: SCHEMA_VERSION,
      repository: this.repository,
      created_at: utcNow(),
      indexed_at: null,
      source_revision: this.gitRevision(),
      records: [],
      skipped: {}
    };
    this._write(index);
    return index;
  }

  load() {
    if (!fs.existsSync(this.indexPath)) {
      throw new Error(`Memory layer not initialised for ${this.repository}. Run init/index first.`);
    }
    const index = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
    if (index.schema_version !== SCHEMA_VERSION) {
      throw new Error('Unsupported memory index schema — rebuild index.');
    }
    return index;
  }

  isInitialised() {
    return fs.existsSync(this.indexPath);
  }

  gitRevision() {
    try {
      return execFileSync('git', ['-C', this.repository, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000
      }).trim();
    } catch {
      return null;
    }
  }

  _sourceFiles() {
    const out = [];
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (IGNORED_DIRECTORIES.has(entry.name)) continue;
          walk(path.join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const full = path.join(dir, entry.name);
        if (!isSecretPath(full)) out.push(full);
      }
    };
    walk(this.repository);
    return out;
  }

  _recordFor(filePath, revision) {
    const data = fs.readFileSync(filePath);
    if (data.length > MAX_FILE_BYTES || isBinary(data)) return null;
    let text;
    try {
      text = data.toString('utf8');
    } catch {
      return null;
    }
    const relativePath = path.relative(this.repository, filePath).split(path.sep).join('/');
    const counts = termCounts(text);
    const chunks = chunkSource(relativePath, text);
    return {
      record_id: `source:${relativePath}:${sha256Bytes(data).slice(0, 16)}`,
      kind: 'source',
      path: relativePath,
      source_revision: revision,
      observed_at: utcNow(),
      content_hash: sha256Bytes(data),
      language: LANGUAGES[path.extname(filePath).toLowerCase()] || 'text',
      line_count: text ? text.split(/\r?\n/).length : 0,
      terms: counts,
      concepts: conceptCounts(text),
      symbols: [],
      imports: [],
      chunks
    };
  }

  index() {
    const index = this.isInitialised() ? this.load() : this.initialise();
    const records = [];
    const skipped = Object.create(null);
    const revision = this.gitRevision();
    for (const filePath of this._sourceFiles()) {
      try {
        const record = this._recordFor(filePath, revision);
        if (!record) {
          skipped.binary_or_large = (skipped.binary_or_large || 0) + 1;
          continue;
        }
        records.push(record);
      } catch {
        skipped.errors = (skipped.errors || 0) + 1;
      }
    }
    index.indexed_at = utcNow();
    index.source_revision = revision;
    index.records = records;
    index.skipped = skipped;
    this._write(index);
    return { indexed: records.length, skipped: Object.values(skipped).reduce((a, b) => a + b, 0) };
  }

  _currentHash(relativePath) {
    const full = path.join(this.repository, relativePath);
    try {
      if (!fs.existsSync(full) || !fs.statSync(full).isFile() || isSecretPath(full)) return null;
      return sha256Bytes(fs.readFileSync(full));
    } catch {
      return null;
    }
  }

  search(query, { limit = 8, includeStale = false } = {}) {
    const queryTerms = termCounts(query);
    const queryConcepts = conceptCounts(query);
    if (!Object.keys(queryTerms).length) throw new Error('Search query must contain a word or identifier.');
    const index = this.load();
    const totalRecords = Math.max(index.records.length, 1);
    const documentFrequency = Object.create(null);
    for (const record of index.records) {
      for (const term of Object.keys(record.terms || {})) {
        documentFrequency[term] = (documentFrequency[term] || 0) + 1;
      }
    }
    const hasLexical = index.records.some((record) =>
      Object.keys(queryTerms).some((term) => record.terms?.[term])
    );
    const results = [];
    for (const record of index.records) {
      const current = this._currentHash(record.path);
      const stale = current !== record.content_hash;
      if (stale && !includeStale) continue;
      const { score, matched } = hybridScore(
        record,
        queryTerms,
        queryConcepts,
        documentFrequency,
        totalRecords
      );
      if (hasLexical && !Object.keys(queryTerms).some((term) => record.terms?.[term])) continue;
      if (score <= 0) continue;
      results.push({
        path: record.path,
        score,
        source_revision: record.source_revision,
        content_hash: record.content_hash,
        stale,
        language: record.language,
        matched_terms: [...matched].sort()
      });
    }
    return results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
  }

  evidence(query, { limit = 8, includeStale = false, preferCode = true } = {}) {
    const queryTerms = termCounts(query);
    const queryConcepts = conceptCounts(query);
    if (!Object.keys(queryTerms).length) throw new Error('Evidence query must contain a word or identifier.');
    const index = this.load();
    let chunks = [];
    for (const record of index.records) {
      for (const chunk of record.chunks || []) chunks.push({ record, chunk });
    }
    if (preferCode) {
      const code = chunks.filter(({ record }) => !['markdown', 'json', 'yaml', 'text'].includes(record.language));
      if (code.length) chunks = code;
    }
    const totalChunks = Math.max(chunks.length, 1);
    const documentFrequency = Object.create(null);
    for (const { chunk } of chunks) {
      for (const term of Object.keys(chunk.terms || {})) {
        documentFrequency[term] = (documentFrequency[term] || 0) + 1;
      }
    }
    const hasLexical = chunks.some(({ chunk }) =>
      Object.keys(queryTerms).some((term) => chunk.terms?.[term])
    );
    const results = [];
    for (const { record, chunk } of chunks) {
      const stale = this._currentHash(record.path) !== record.content_hash;
      if (stale && !includeStale) continue;
      let { score, matched } = hybridScore(
        chunk,
        queryTerms,
        queryConcepts,
        documentFrequency,
        totalChunks
      );
      if (hasLexical && !Object.keys(queryTerms).some((term) => chunk.terms?.[term])) continue;
      const symbolTerms = termCounts(chunk.name);
      if (Object.keys(queryTerms).some((term) => symbolTerms[term])) score += 2;
      if (score <= 0) continue;
      results.push({
        path: record.path,
        symbol: chunk.name,
        kind: chunk.kind,
        start_line: chunk.start_line,
        end_line: chunk.end_line,
        score,
        source_revision: record.source_revision,
        content_hash: record.content_hash,
        stale,
        matched_terms: [...matched].sort()
      });
    }
    return results
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.start_line - b.start_line)
      .slice(0, limit);
  }

  show(relativePath, start = 1, end = null) {
    if (start < 1) throw new Error('Start line must be >= 1');
    const full = path.resolve(this.repository, relativePath);
    if (!full.startsWith(this.repository)) throw new Error('Path outside approved repository');
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`Missing file: ${relativePath}`);
    if (isSecretPath(full)) throw new Error('Secret path blocked');
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    const finalLine = end == null ? lines.length : Math.min(end, lines.length);
    const out = [];
    for (let i = start; i <= finalLine; i++) out.push([i, lines[i - 1] ?? '']);
    return out;
  }

  evidencePack(query, { limit = 8, maxCharacters = 12000, preferCode = true } = {}) {
    const results = this.evidence(query, { limit, preferCode, includeStale: false });
    const snippets = [];
    let used = 0;
    let omitted = 0;
    for (const result of results) {
      const sourceLines = this.show(result.path, result.start_line, result.end_line);
      const content = sourceLines.map(([n, line]) => `${n}: ${line}`).join('\n');
      if (used + content.length > maxCharacters) {
        omitted += 1;
        continue;
      }
      snippets.push({
        citation: `${result.path}:${result.start_line}-${result.end_line}@${result.content_hash.slice(0, 12)}`,
        path: result.path,
        start_line: result.start_line,
        end_line: result.end_line,
        content_hash: result.content_hash,
        source_revision: result.source_revision,
        content
      });
      used += content.length;
    }
    return { query, snippets, omitted_results: omitted };
  }

  formatPackForPrompt(pack) {
    if (!pack?.snippets?.length) return '';
    const blocks = pack.snippets.map(
      (s) => `[source: ${s.citation}]\n${s.content}`
    );
    const note = pack.omitted_results
      ? `\n(${pack.omitted_results} additional evidence spans omitted due to size budget)`
      : '';
    return `Approved repository evidence (revision-pinned; prefer these citations):\n\n${blocks.join('\n\n')}${note}`;
  }

  status() {
    if (!this.isInitialised()) {
      return {
        initialised: false,
        repository: this.repository,
        records: 0,
        stale_records: 0,
        chunks: 0
      };
    }
    const index = this.load();
    let stale = 0;
    for (const record of index.records) {
      if (this._currentHash(record.path) !== record.content_hash) stale += 1;
    }
    return {
      initialised: true,
      repository: this.repository,
      created_at: index.created_at,
      indexed_at: index.indexed_at,
      source_revision: index.source_revision,
      records: index.records.length,
      chunks: index.records.reduce((n, r) => n + (r.chunks?.length || 0), 0),
      stale_records: stale,
      skipped: index.skipped || {}
    };
  }

  _write(index) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    const tmp = path.join(this.stateDir, `index.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.indexPath);
  }
}

module.exports = { MemoryIndex, STATE_DIRECTORY };
