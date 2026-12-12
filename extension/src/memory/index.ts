/* eslint-disable @typescript-eslint/no-var-requires */
const impl = require('./memory-index.cjs') as {
  MemoryIndex: new (repository: string) => MemoryIndex;
  STATE_DIRECTORY: string;
};

export type MemorySearchHit = {
  path: string;
  score: number;
  source_revision?: string | null;
  content_hash: string;
  stale: boolean;
  language: string;
  matched_terms: string[];
};

export type MemoryEvidenceHit = {
  path: string;
  symbol: string;
  kind: string;
  start_line: number;
  end_line: number;
  score: number;
  content_hash: string;
  stale: boolean;
};

export type MemoryEvidencePack = {
  query: string;
  snippets: Array<{
    citation: string;
    path: string;
    start_line: number;
    end_line: number;
    content_hash: string;
    content: string;
  }>;
  omitted_results: number;
};

export type MemoryStatus = {
  initialised: boolean;
  repository: string | null;
  records: number;
  stale_records: number;
  chunks: number;
  indexed_at?: string | null;
  source_revision?: string | null;
  created_at?: string;
  skipped?: Record<string, number>;
};

export type MemoryIndex = {
  initialise(): unknown;
  index(): { indexed: number; skipped: number };
  isInitialised(): boolean;
  search(query: string, opts?: { limit?: number; includeStale?: boolean }): MemorySearchHit[];
  evidence(query: string, opts?: { limit?: number; preferCode?: boolean }): MemoryEvidenceHit[];
  evidencePack(query: string, opts?: { limit?: number; maxCharacters?: number; preferCode?: boolean }): MemoryEvidencePack;
  formatPackForPrompt(pack: MemoryEvidencePack): string;
  status(): MemoryStatus;
  show(relativePath: string, start?: number, end?: number | null): Array<[number, string]>;
};

export const MemoryIndex = impl.MemoryIndex;
export const STATE_DIRECTORY = impl.STATE_DIRECTORY;
