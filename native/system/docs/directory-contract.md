# Directory behavior contract

The `./directory` entry supplies POSIX mechanisms, not authorization. Callers choose an authorized directory and retain every handle until its consumers finish. The Harness browser provider records grant-root identities and verifies its logical paths before publishing results.

## Opened objects

`DirectoryHandle.open(path)` requires an absolute path and retains a search-only descriptor (`O_PATH` on Linux, `O_SEARCH` on macOS) with `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK`. Traversal does not require permission to list ancestor contents. Only the final component is excluded from link traversal. To exclude replacement ancestors, open the filesystem root and call `openChild(name)` for each canonical segment. Child opens and creation reject empty names, dot, dot-dot, slash and NUL.

Each handle owns its descriptor; children remain usable after their parent closes. `identity` returns copied device and inode values captured by `fstat`, without transferring native ownership. `createDirectory(name)` runs nonrecursive `mkdirat` against the retained parent with mode 0777 subject to umask. Renaming or replacing the original path does not redirect these operations.

`volumeIdentity()` returns a lowercase UUID. macOS reads the filesystem UUID through `fgetattrlist`. Linux reads the Btrfs subvolume UUID with `BTRFS_IOC_GET_SUBVOL_INFO` through a readable descriptor opened relative to the retained descriptor. Unsupported filesystems, kernels without the ioctl and zero UUIDs return absence. Other syscall failures reject. The query completes before close. Persistent consumers retain inode evidence, and live consumers verify the opened device and inode against the selected path.

## Enumeration and failures

`read(count)` accepts integers from 1 through 65,536 and returns at most that many entries, including ordinary files. Entries contain names and directory/link flags; link targets are not accessed. The reader uses an independent `openat(fd, ".")` descriptor and `fdopendir`, so it does not share an enumeration offset with another handle. End of directory returns an empty array on subsequent reads. Each worker clears and captures errno around `readdir`, separating EOF from failure.

System calls run in asynchronous Node-API work. Syscall failures reject with code, positive errno and syscall name; invalid arguments, unavailable addons and unsupported platforms reject without a filesystem fallback. No operation compiles a binding at installation or runtime.

## Path enumeration with selected file metadata

`readDirectoryFileMetadata(path, filename)` uses the addon already loaded by `tryLockExclusive` or `DirectoryHandle.open` in the same Node environment. When the operation is unavailable, every call returns `undefined` synchronously. When available, it returns a promise for every name in Node's bytewise `readdir` order. The worker resolves the absolute directory path, including links, and performs a path stat for the requested regular file. `file` carries the `dev`, `ino`, `size`, `mtimeNs` and `ctimeNs` bigint fields from that stat. The enumeration and lookup can observe different concurrent changes.

A missing file result requires the caller to use its ordinary stat on the name it selects. This includes links, special files, failed file lookups and identifiers or nanosecond timestamps outside the signed 64-bit range. Directory lookup failures report the same code, negative errno, syscall, path and message as Node's `readdir`. When Node's permission model is active or the platform, binary or export is unavailable, the entire result is `undefined` and the caller must enumerate the directory itself. Each call releases its native resources before its promise settles.

## Completion and cleanup

Operations on one handle run serially. `close()` refuses subsequent work and returns the same promise on repeated calls; it closes the reader and descriptor after all previously admitted operations settle. Stopping a caller's wait does not cancel a running syscall or permit early resource release.

Queued work retains its native owner. Environment cleanup waits for running work, closes newly opened descriptors that cannot be delivered, and releases wrapped handles when the environment exits. Native ownership transfers to a JavaScript object only after result construction succeeds; a terminating Worker may refuse object creation before cleanup hooks run.

`test/directory.test.js` exercises retained-object reads and creation, bounded batches, invalid native inputs, ordered close, and forced Worker termination. The Worker cases count references to their own private directory before and after exit. Packed-install verification repeats directory replacement through the installed public entry. The Gateway's native relocation fixture verifies the same subvolume UUID and actual UserDoc reads after an unmount changes the Linux device number.
