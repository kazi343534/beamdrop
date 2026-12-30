'use strict';

// Dedicated worker that gives Beam a streaming write path to OPFS on browsers
// (Safari / iOS Safari before 26) that only expose createSyncAccessHandle().
// Each file is opened, written sequentially, and closed from this worker so the
// page never keeps more than a handful of open handles even for large albums.

const files = new Map();
let rootPromise = null;

function getRoot() {
  if (!navigator.storage?.getDirectory) {
    throw new Error('OPFS is not available in this browser.');
  }
  if (!rootPromise) rootPromise = navigator.storage.getDirectory();
  return rootPromise;
}

async function openFile(message) {
  const { fileId, dirName, fileName } = message;
  if (files.has(fileId)) return;

  const root = await getRoot();
  const dir = await root.getDirectoryHandle(dirName, { create: true });
  const handle = await dir.getFileHandle(fileName, { create: true });
  if (typeof handle.createSyncAccessHandle !== 'function') {
    throw new Error('Synchronous OPFS access is not supported in this browser.');
  }
  const access = await handle.createSyncAccessHandle();
  files.set(fileId, { access, position: 0 });
}

async function writeFile(message) {
  const entry = files.get(message.fileId);
  if (!entry) throw new Error('The file is not open on this device.');

  const buffer = await message.blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let written = 0;
  while (written < bytes.byteLength) {
    const count = entry.access.write(bytes.subarray(written), { at: entry.position + written });
    if (!(count > 0)) throw new Error('Storage write did not make progress.');
    written += count;
  }
  entry.position += written;
  return written;
}

function closeFile(fileId) {
  const entry = files.get(fileId);
  if (!entry) return;
  files.delete(fileId);
  try {
    entry.access.flush();
  } finally {
    try {
      entry.access.close();
    } catch {}
  }
}

function abortFile(fileId) {
  const entry = files.get(fileId);
  if (!entry) return;
  files.delete(fileId);
  try {
    entry.access.truncate(0);
  } catch {}
  try {
    entry.access.flush();
  } catch {}
  try {
    entry.access.close();
  } catch {}
}

self.onmessage = async (event) => {
  const message = event.data || {};
  const { id, op } = message;
  try {
    let result = { id, ok: true };
    if (op === 'ping') {
      result.supported = true;
    } else if (op === 'open') {
      await openFile(message);
    } else if (op === 'write') {
      result.bytes = await writeFile(message);
    } else if (op === 'close') {
      closeFile(message.fileId);
    } else if (op === 'abort') {
      abortFile(message.fileId);
    } else {
      throw new Error('Unknown storage worker operation.');
    }
    self.postMessage(result);
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message || String(error) });
  }
};
