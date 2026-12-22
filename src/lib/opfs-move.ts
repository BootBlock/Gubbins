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

/**
 * Move one file, **replacing** any file at the destination.
 *
 * At every moment the whole file is under one name or the other. A failure reaches the caller with
 * the source still in place, so the move can be tried again.
 */
export async function moveFile(
  source: { readonly directory: FileSystemDirectoryHandle; readonly name: string },
  target: { readonly directory: FileSystemDirectoryHandle; readonly name: string },
): Promise<void> {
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

  // `createWritable` stages its bytes until it closes, so a copy that is interrupted leaves at most
  // an empty file under the new name.
  const handle = await target.directory.getFileHandle(target.name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(await file.getFile());
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => {});
    throw error;
  }
  await source.directory.removeEntry(source.name);
}
