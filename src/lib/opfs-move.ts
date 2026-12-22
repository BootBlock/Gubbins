/**
 * Moving a file within the Origin Private File System, in every browser the app runs in.
 *
 * `move` is not in lib.dom, and its forms differ. Chromium and Firefox take a new name, a directory,
 * or both. WebKit takes only both, and rejects a name alone. So this always gives both.
 */
interface MovableFileHandle extends FileSystemFileHandle {
  move?(directory: FileSystemDirectoryHandle, name: string): Promise<void>;
}

/**
 * True for the error that means an entry is not there, as opposed to one that cannot be read. Matched
 * on `name` rather than `instanceof DOMException`, because test doubles and non-DOM hosts throw the
 * same shape. The File System Access API reports a missing entry in the same way.
 */
export function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'NotFoundError'
  );
}

/** The handle of a file, or `null` when there is none. Every other failure reaches the caller. */
export async function findFile(
  directory: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemFileHandle | null> {
  try {
    return await directory.getFileHandle(name);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Remove a file. One that is not there is not an error. */
export async function removeFile(directory: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** A file, by its directory and name. It need not exist. */
export interface FilePlace {
  readonly directory: FileSystemDirectoryHandle;
  readonly name: string;
}

/**
 * Copy one file, replacing any file at the destination. A failure leaves nothing there.
 *
 * `createWritable` stages its bytes until it closes, so a tab that is closed during the copy leaves at
 * most an empty file under the new name.
 */
export async function copyFile(source: FilePlace, target: FilePlace): Promise<void> {
  const content = await (await source.directory.getFileHandle(source.name)).getFile();
  let writable: FileSystemWritableFileStream | undefined;
  try {
    const handle = await target.directory.getFileHandle(target.name, { create: true });
    writable = await handle.createWritable();
    await writable.write(content);
    await writable.close();
  } catch (error) {
    await writable?.abort?.().catch(() => {});
    await removeFile(target.directory, target.name).catch(() => {});
    throw error;
  }
}

/**
 * Move one file, **replacing** any file at the destination.
 *
 * At every moment the whole file is under one name or the other. A failure reaches the caller with
 * the source still in place and nothing at the destination, so the move can be tried again. The one
 * exception is a source that can neither be removed nor be read: then the copy stays as well.
 */
export async function moveFile(source: FilePlace, target: FilePlace): Promise<void> {
  const file: MovableFileHandle = await source.directory.getFileHandle(source.name);
  // Not every browser moves a file onto one that exists.
  await removeFile(target.directory, target.name);

  if (typeof file.move === 'function') {
    try {
      await file.move(target.directory, target.name);
      return;
    } catch (error) {
      // Copy instead, but only where the refusal left everything as it was.
      const untouched =
        (await findFile(source.directory, source.name)) !== null &&
        (await findFile(target.directory, target.name)) === null;
      if (!untouched) throw error;
    }
  }

  const copied = (await file.getFile()).size;
  await copyFile(source, target);
  try {
    await removeFile(source.directory, source.name);
  } catch (error) {
    // Something has the source open and will go on using it, so the copy must not stay beside it. But
    // the copy goes only when the source is there, can be read to its end, and is no shorter. What
    // has it open can have added to it since the copy.
    const left = await findFile(source.directory, source.name)
      .then(async (found) => found && (await (await found.getFile()).arrayBuffer()).byteLength)
      .catch(() => undefined);
    // It is gone after all, so the move is done.
    if (left === null) return;
    if (left !== undefined && left >= copied) {
      await removeFile(target.directory, target.name).catch(() => {});
    }
    throw error;
  }
}
