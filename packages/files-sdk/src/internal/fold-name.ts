// How the most lenient backend compares file names. A guard that keeps a key
// off a reserved name (a `.trash` folder, a `.meta.json` sidecar), or that asks
// whether two paths are one file, has to see through every spelling a backend
// accepts, and `toLowerCase()` misses many. APFS and ext4's casefold folders
// read `ſ` (U+017F) as `s`, `ß` as `ss` and `ﬆ` as `st`; both ext4 and HFS+
// skip invisible characters such as U+200C; ZFS can compare compatibility forms
// (`．` as `.`).

// macOS writes a name's final `.` as this private-use character on volumes that
// can't store one (exFAT, SMB), and reads it back as `.` anywhere in the name.
const MAC_DOT = "\uF029";

const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

// Windows ignores the dots and spaces a name ends in. The lookbehind lets the
// match start only at the first of them, so the engine can't retry at each one:
// that backtracking is what makes a bare `[. ]+$` polynomial (ReDoS) on input
// like `"x.meta.json....    "`.
const TRAILING_NOISE = /(?<=[^. ])[. ]+$/u;

/**
 * `name` in a form that is equal for every two names some backend treats as one
 * file. For comparison only, never for storage. It is wider than any single
 * backend on purpose: a false match refuses an oddly spelled key, while a miss
 * lets a caller overwrite or delete what the guard protects.
 */
export const foldName = (name: string): string =>
  name
    .replaceAll(MAC_DOT, ".")
    .replaceAll(INVISIBLE, "")
    .normalize("NFKD")
    // Neither direction is enough: `ſ` and `ß` only change going up, `ẞ` only
    // going down.
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKD")
    .replace(TRAILING_NOISE, "");
