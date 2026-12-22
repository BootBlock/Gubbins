/**
 * An in-memory Origin Private File System, complete enough for the real `opfs-sahpool` VFS.
 *
 * The rules that decide whether data survives are kept: a sync access handle is exclusive, a file
 * that it or an open `createWritable` stream holds cannot be moved, replaced or removed, a stream
 * commits only when it is closed, a missing entry is a `NotFoundError`, and so is a `File` of an entry that
 * went since. {@link SimulatedOpfs.clone} stands for a tab killed part-way,
 * because it copies the bytes as they are and holds none of the handles.
 */
import { vi } from 'vitest';

interface FileNode {
  readonly kind: 'file';
  bytes: Uint8Array<ArrayBuffer>;
  /** What the device has for certain, while a sync access handle wrote something that it did not flush. */
  flushed: Uint8Array<ArrayBuffer> | null;
  /** A sync access handle has it open, which excludes every other use. */
  locked: boolean;
  /** How many `createWritable` streams are open on it. They exclude everything except each other. */
  streams: number;
  /** The one stream was opened with the mode `exclusive`, so it excludes other streams too. */
  hasExclusiveStream: boolean;
  /** When it was last written, as a count that only goes up. */
  modified: number;
}
interface DirectoryNode {
  readonly kind: 'directory';
  readonly entries: Map<string, FileNode | DirectoryNode>;
}

/**
 * Which `move` a file handle has. Chromium and Firefox take a name alone, a directory alone, or
 * both. WebKit takes only the directory and the name together. `onto-nothing` takes every form, and
 * refuses a name that is in use, which the standard permits. `none` is a browser without it, and
 * `refused` is one that has it and rejects every call.
 */
export type MoveSupport = 'every-form' | 'directory-and-name' | 'onto-nothing' | 'refused' | 'none';

let lastWrite = 0;
const newFile = (bytes: Uint8Array<ArrayBuffer> = new Uint8Array()): FileNode => ({
  kind: 'file',
  bytes,
  flushed: null,
  locked: false,
  streams: 0,
  hasExclusiveStream: false,
  modified: (lastWrite += 1),
});

const notFound = (name: string) => new DOMException(`No entry "${name}".`, 'NotFoundError');
const isInUse = (file: FileNode) => file.locked || file.streams > 0;
const locked = (name: string, error = 'NoModificationAllowedError') =>
  new DOMException(`"${name}" is in use.`, error);
const mismatch = (name: string) => new DOMException(`"${name}" is another kind.`, 'TypeMismatchError');

/** Web Locks for one origin: each request waits for the one before it under the same name. */
export function simulatedLocks() {
  const last = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, work: () => Promise<T>): Promise<T> {
      const result = (last.get(name) ?? Promise.resolve()).then(work);
      last.set(
        name,
        result.catch(() => {}),
      );
      return result;
    },
  };
}

export class SimulatedOpfs {
  move: MoveSupport = 'every-form';
  /** Every change to the tree, in order: `move a -> b`, `remove a`, `write a`. */
  readonly log: string[] = [];
  /** Set to make an operation fail: it is given each {@link log} line before that change happens. */
  failBefore: (operation: string) => boolean = () => false;
  /**
   * Set to make a flush fail, by the name of the file. What was written stays written. The bytes are those of
   * the file, and a test can change them, as a faulty device does.
   */
  failFlush: (name: string, bytes: Uint8Array) => boolean = () => false;
  /** Files whose sync access handle cannot be opened, by name. */
  readonly unopenable = new Set<string>();
  /** Files whose content cannot be read, by name. */
  readonly unreadable = new Set<string>();
  /** Directories that cannot be made, by name, as on a full device. */
  readonly uncreatable = new Set<string>();
  /** Directories whose entries cannot be listed, by name. */
  readonly unlistable = new Set<string>();
  /** How many bytes all the files together may have. A write that needs more fails, and changes nothing. */
  quota = Infinity;
  /** Set for a browser that gives a file with an open sync access handle to nothing but that handle. */
  refusesHeldFiles = false;
  /**
   * How many bytes a sync access handle puts on the device at a time, which can depend on the length of the
   * write. Each piece is a change of its own, so a tab can be closed, or a write can fail, with only the
   * first part of a file there.
   */
  pieceBytes: number | ((length: number) => number) = Infinity;
  /** What opening a file that is in use is refused with. Older WebKit says `InvalidStateError`. */
  inUseError = 'NoModificationAllowedError';
  /** Set to open sync access handles a moment later, so that one can fail before the others open. */
  slowToOpen = false;

  readonly root: DirectoryNode;

  constructor(root: DirectoryNode = { kind: 'directory', entries: new Map() }) {
    this.root = root;
  }

  /** The same bytes, with no handle open: what the next tab finds after this one is killed. */
  clone(): SimulatedOpfs {
    return this.#copy((node) => node.bytes);
  }

  /**
   * As {@link clone}, after the power went: a write that was not flushed is gone. A flush that failed can have
   * stored everything all the same, so here it did.
   */
  afterPowerCut(): SimulatedOpfs {
    return this.#copy((node) => node.flushed ?? node.bytes);
  }

  #copy(bytesOf: (node: FileNode) => Uint8Array<ArrayBuffer>): SimulatedOpfs {
    const copy = <T extends FileNode | DirectoryNode>(node: T): T =>
      (node.kind === 'file'
        ? { ...newFile(bytesOf(node).slice()), modified: node.modified }
        : {
            kind: 'directory',
            entries: new Map([...node.entries].map(([name, child]) => [name, copy(child)])),
          }) as T;
    const next = new SimulatedOpfs(copy(this.root));
    next.move = this.move;
    next.refusesHeldFiles = this.refusesHeldFiles;
    next.pieceBytes = this.pieceBytes;
    next.inUseError = this.inUseError;
    return next;
  }

  /** Put a file at `path`, creating its directories. */
  write(path: string, content: string | Uint8Array): void {
    const names = path.split('/');
    const name = names.pop()!;
    let directory = this.root;
    for (const part of names) {
      let next = directory.entries.get(part);
      if (!next) directory.entries.set(part, (next = { kind: 'directory', entries: new Map() }));
      if (next.kind !== 'directory') throw mismatch(part);
      directory = next;
    }
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    directory.entries.set(name, newFile(new Uint8Array(bytes)));
  }

  /** Make the file at `path` the one that was written last, and change nothing in it. */
  touch(path: string): void {
    let node: FileNode | DirectoryNode | undefined = this.root;
    for (const part of path.split('/')) {
      node = node?.kind === 'directory' ? node.entries.get(part) : undefined;
    }
    if (node?.kind !== 'file') throw notFound(path);
    node.modified = lastWrite += 1;
  }

  /** Remove the entry at `path`, whatever holds it. */
  remove(path: string): void {
    const names = path.split('/');
    const name = names.pop()!;
    let directory: FileNode | DirectoryNode | undefined = this.root;
    for (const part of names) {
      directory = directory?.kind === 'directory' ? directory.entries.get(part) : undefined;
    }
    if (directory?.kind !== 'directory' || !directory.entries.delete(name)) throw notFound(path);
  }

  /** Every file as text, by path. */
  texts(): Record<string, string> {
    return Object.fromEntries(
      [...this.#walk(this.root, '')].map(([path, bytes]) => [path, new TextDecoder().decode(bytes)]),
    );
  }

  /** The bytes of every file, by path. */
  files(): Record<string, Uint8Array> {
    return Object.fromEntries(this.#walk(this.root, ''));
  }

  has(name: string): boolean {
    return this.root.entries.has(name);
  }

  *#walk(directory: DirectoryNode, prefix: string): Generator<[string, Uint8Array]> {
    for (const [name, node] of directory.entries) {
      if (node.kind === 'file') yield [prefix + name, node.bytes.slice()];
      else yield* this.#walk(node, `${prefix}${name}/`);
    }
  }

  /** @internal Refuse to make one file this much longer when there is no room for it. */
  grow(by: number): void {
    if (this.quota === Infinity) return;
    const used = Object.values(this.files()).reduce((total, bytes) => total + bytes.byteLength, 0);
    if (used + by > this.quota) throw new DOMException('The device is full.', 'QuotaExceededError');
  }

  /** @internal Record a change, or refuse it where the test asked for that. */
  change(operation: string): void {
    if (this.failBefore(operation)) throw new Error(`interrupted before: ${operation}`);
    this.log.push(operation);
  }

  /** Make this the origin's file system, with the globals that sqlite-wasm looks for, and Web Locks. */
  install(extraNavigator: Record<string, unknown> = {}): this {
    vi.stubGlobal('FileSystemHandle', class {});
    vi.stubGlobal('FileSystemDirectoryHandle', SimulatedDirectoryHandle);
    vi.stubGlobal('FileSystemFileHandle', SimulatedFileHandle);
    vi.stubGlobal('navigator', {
      locks: simulatedLocks(),
      ...extraNavigator,
      storage: { getDirectory: async () => new SimulatedDirectoryHandle(this, '', this.root) },
    });
    return this;
  }
}

class SimulatedDirectoryHandle {
  readonly kind = 'directory';
  readonly opfs: SimulatedOpfs;
  readonly name: string;
  readonly node: DirectoryNode;

  constructor(opfs: SimulatedOpfs, name: string, node: DirectoryNode) {
    this.opfs = opfs;
    this.name = name;
    this.node = node;
  }

  async getDirectoryHandle(name: string, options: { create?: boolean } = {}) {
    let node = this.node.entries.get(name);
    if (!node) {
      if (!options.create) throw notFound(name);
      if (this.opfs.uncreatable.has(name)) {
        throw new DOMException('The device is full.', 'QuotaExceededError');
      }
      node = { kind: 'directory', entries: new Map() };
      this.node.entries.set(name, node);
    }
    if (node.kind !== 'directory') throw mismatch(name);
    return new SimulatedDirectoryHandle(this.opfs, name, node);
  }

  async getFileHandle(name: string, options: { create?: boolean } = {}) {
    let node = this.node.entries.get(name);
    if (!node) {
      if (!options.create) throw notFound(name);
      node = newFile();
      this.node.entries.set(name, node);
    }
    if (node.kind !== 'file') throw mismatch(name);
    return new SimulatedFileHandle(this.opfs, this.node, name);
  }

  async removeEntry(name: string, options: { recursive?: boolean } = {}) {
    const node = this.node.entries.get(name);
    if (!node) throw notFound(name);
    if (node.kind === 'directory' && node.entries.size > 0 && !options.recursive) {
      throw new DOMException(`"${name}" is not empty.`, 'InvalidModificationError');
    }
    const inUse = (entry: FileNode | DirectoryNode): boolean =>
      entry.kind === 'file' ? isInUse(entry) : [...entry.entries.values()].some(inUse);
    if (inUse(node)) throw locked(name);
    this.opfs.change(`remove ${name}`);
    this.node.entries.delete(name);
  }

  async *entries() {
    if (this.opfs.unlistable.has(this.name)) {
      throw new DOMException(`"${this.name}" cannot be listed.`, 'NotReadableError');
    }
    for (const [name, node] of [...this.node.entries]) {
      yield [
        name,
        node.kind === 'file'
          ? new SimulatedFileHandle(this.opfs, this.node, name)
          : new SimulatedDirectoryHandle(this.opfs, name, node),
      ] as const;
    }
  }

  [Symbol.asyncIterator]() {
    return this.entries();
  }
}

class SimulatedFileHandle {
  readonly kind = 'file';
  readonly opfs: SimulatedOpfs;
  readonly parent: DirectoryNode;
  readonly name: string;
  readonly move?: (...args: unknown[]) => Promise<void>;

  constructor(opfs: SimulatedOpfs, parent: DirectoryNode, name: string) {
    this.opfs = opfs;
    this.parent = parent;
    this.name = name;
    if (opfs.move !== 'none') this.move = (...args) => this.#move(args);
  }

  #node(): FileNode {
    const node = this.parent.entries.get(this.name);
    if (node?.kind !== 'file') throw notFound(this.name);
    return node;
  }

  async #move(args: unknown[]) {
    if (this.opfs.move === 'refused') throw new DOMException('Not allowed.', 'NotAllowedError');
    if (this.opfs.move === 'directory-and-name' && args.length < 2) {
      throw new TypeError('Not enough arguments');
    }
    const node = this.#node();
    if (isInUse(node)) throw locked(this.name);
    const directory = typeof args[0] === 'string' ? this.parent : (args[0] as SimulatedDirectoryHandle).node;
    const name = args.find((argument) => typeof argument === 'string') ?? this.name;
    const replaced = directory.entries.get(name);
    if (replaced && replaced !== node) {
      if (replaced.kind !== 'file') throw mismatch(name);
      if (isInUse(replaced)) throw locked(name);
      if (this.opfs.move === 'onto-nothing') {
        throw new DOMException(`"${name}" exists.`, 'InvalidModificationError');
      }
    }
    this.opfs.change(`move ${this.name} -> ${name}`);
    this.parent.entries.delete(this.name);
    directory.entries.set(name, node);
  }

  async getFile() {
    if (this.opfs.unreadable.has(this.name)) {
      throw new DOMException(`"${this.name}" cannot be read.`, 'NotReadableError');
    }
    const node = this.#node();
    if (this.opfs.refusesHeldFiles && node.locked) throw locked(this.name);
    const file = new File([node.bytes.slice()], this.name, { lastModified: node.modified });
    return this.#whileThere(node, file);
  }

  /** A `File` is a view of the entry, and not a copy. So it can no longer be read when that went. */
  #whileThere<T extends Blob>(node: FileNode, blob: T): T {
    const { slice, arrayBuffer, text } = blob;
    const check = () => {
      if (this.parent.entries.get(this.name) !== node) throw notFound(this.name);
    };
    return Object.assign(blob, {
      slice: (...range: Parameters<Blob['slice']>) => this.#whileThere(node, slice.apply(blob, range)),
      arrayBuffer: async () => (check(), await arrayBuffer.call(blob)),
      text: async () => (check(), await text.call(blob)),
    });
  }

  async createWritable({ mode = 'siloed' }: { mode?: 'siloed' | 'exclusive' } = {}) {
    const node = this.#node();
    const isExclusive = mode === 'exclusive';
    if (node.locked || node.hasExclusiveStream || (isExclusive && node.streams > 0)) {
      throw locked(this.name, this.opfs.inUseError);
    }
    node.streams += 1;
    node.hasExclusiveStream = isExclusive;
    const staged: Blob[] = [];
    let open = true;
    /** Give the file back once, however the stream ends. A stream that has ended takes no more. */
    const end = () => {
      if (!open) throw new TypeError(`The stream for "${this.name}" is closed.`);
      open = false;
      node.streams -= 1;
      node.hasExclusiveStream = false;
    };
    return {
      write: async (data: BlobPart) => {
        if (!open) throw new TypeError(`The stream for "${this.name}" is closed.`);
        staged.push(new Blob([data]));
      },
      close: async () => {
        end();
        const bytes = new Uint8Array(await new Blob(staged).arrayBuffer());
        this.opfs.change(`write ${this.name}`);
        this.opfs.grow(bytes.byteLength - node.bytes.byteLength);
        node.bytes = bytes;
        node.flushed = null;
        node.modified = lastWrite += 1;
      },
      abort: async () => {
        if (open) end();
      },
    };
  }

  async createSyncAccessHandle() {
    if (this.opfs.slowToOpen && !this.opfs.unopenable.has(this.name)) {
      await new Promise((resolve) => setTimeout(resolve));
    }
    const node = this.#node();
    if (isInUse(node) || this.opfs.unopenable.has(this.name)) {
      throw locked(this.name, this.opfs.inUseError);
    }
    node.locked = true;
    const { opfs, name } = this;
    let open = true;
    /** A closed handle refuses everything except to be closed again. */
    const opened = () => {
      if (!open) throw new DOMException(`"${name}" is closed.`, 'InvalidStateError');
      return node;
    };
    const resize = (size: number) => {
      opfs.grow(size - opened().bytes.byteLength);
      node.flushed ??= node.bytes.slice();
      const next = new Uint8Array(size);
      next.set(opened().bytes.subarray(0, size));
      node.bytes = next;
      node.modified = lastWrite += 1;
    };
    return {
      getSize: () => opened().bytes.byteLength,
      flush: () => {
        const isRefused = opfs.failFlush(name, opened().bytes);
        node.flushed = null;
        if (isRefused) {
          throw new DOMException(`"${name}" was not stored.`, 'UnknownError');
        }
      },
      close: () => {
        // The file can be open again by now, through another handle.
        if (open) node.locked = false;
        open = false;
      },
      truncate: resize,
      read: (target: ArrayBufferView, { at = 0 } = {}) => {
        const source = opened().bytes.subarray(at, at + target.byteLength);
        new Uint8Array(target.buffer, target.byteOffset, target.byteLength).set(source);
        return source.byteLength;
      },
      write: (data: ArrayBufferView, { at = 0 } = {}) => {
        opened();
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const { pieceBytes } = opfs;
        const size = typeof pieceBytes === 'number' ? pieceBytes : pieceBytes(bytes.byteLength);
        let written = 0;
        do {
          const piece = bytes.subarray(written, written + size);
          opfs.change(`write ${name}`);
          if (at + written + piece.byteLength > node.bytes.byteLength) {
            resize(at + written + piece.byteLength);
          }
          node.flushed ??= node.bytes.slice();
          node.bytes.set(piece, at + written);
          node.modified = lastWrite += 1;
          written += piece.byteLength;
        } while (written < bytes.byteLength);
        return written;
      },
    };
  }
}
