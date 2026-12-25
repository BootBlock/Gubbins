/**
 * The browser build of sqlite-wasm, running under Node.
 *
 * The package gives Node a different build, which has no OPFS support at all. Tests of the
 * `opfs-sahpool` VFS need the one that ships, so it is loaded from its file, and its WASM binary is
 * read from disk because Node's `fetch` does not take a `file:` URL.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { repoPath } from './repo-path';

const DIST = repoPath(import.meta.dirname, 'node_modules', '@sqlite.org', 'sqlite-wasm', 'dist');

/** Instantiate a new, separate copy of the module: its VFSes and in-memory files are its own. */
export async function initBrowserSqlite(): Promise<Sqlite3Static> {
  const { default: init } = (await import(/* @vite-ignore */ pathToFileURL(`${DIST}/index.mjs`).href)) as {
    default: (options: { wasmBinary: Uint8Array }) => Promise<Sqlite3Static>;
  };
  // Node is not cross-origin isolated, so the module says that the primary VFS is unavailable.
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await init({ wasmBinary: readFileSync(`${DIST}/sqlite3.wasm`) });
  } finally {
    console.warn = warn;
  }
}
