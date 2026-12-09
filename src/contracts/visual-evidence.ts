import { factoryCommitIdentity } from './commit-identity.js';
import { workIdPattern } from './work-id.js';
/**
 * Visual evidence (ADR 0021): the Builder of a publication activation publishes the files it left in `/artifacts/evidence/` as ONE orphan
 * commit pushed to a hidden ref of the product repository, `refs/factory/evidence/<work>/<head>`: not a branch, not cloned, no `on: push`.
 * It does so only through the exact command Control derives here, the same text the Builder Host push policy allows: a fixed Python
 * program carried INLINE in the command, so nothing the Builder can write stands for the program. The agent chooses neither the program
 * nor its parameters. Its answer is one JSON line: the commit (null when there was nothing to publish), the ref, and the accepted files,
 * each with its kind (`image`: embedded in the body; `link`: linked), and the refused files, each with its reason. A file is accepted only
 * when its first bytes are the type its extension names, within the limits; the excess files are refused, never the round.
 */
const commitPattern = /^[0-9a-f]{40}$/;
/** The guest directory the Builder leaves its Visual evidence in. */
export const visualEvidenceDirectory = '/artifacts/evidence';
/** The hidden evidence ref of one Work at one published head; `null` when either is not an identity the Factory issues. */
export const visualEvidenceRef = (workId: string, head: string): string | null =>
  workIdPattern.test(workId) && commitPattern.test(head) ? `refs/factory/evidence/${workId}/${head}` : null;

/** The kind of each allowed extension: an image the body embeds, or a video it links. */
export const visualEvidenceKinds: Readonly<Record<string, 'image' | 'link'>> = Object.freeze({
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  mp4: 'link',
  webm: 'link',
});
const MB = 1024 * 1024;
/** At most 10 files of at most 10 MB each, 25 MB per round. */
export const visualEvidenceLimits = Object.freeze({ files: 10, fileBytes: 10 * MB, roundBytes: 25 * MB });
/** The names the raw link can carry. */
export const visualEvidenceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// No single quote in it: it travels as ONE single-quoted word of the command, and every value reaches it as an argument.
const program = String.raw`
import json, os, re, stat, subprocess, sys
directory, checkout, remote, ref = sys.argv[1:5]
identity = ${JSON.stringify(factoryCommitIdentity)}
# The commit never depends on a Git identity configured in the guest.
os.environ.update({"GIT_AUTHOR_NAME": identity["name"], "GIT_AUTHOR_EMAIL": identity["email"], "GIT_COMMITTER_NAME": identity["name"], "GIT_COMMITTER_EMAIL": identity["email"]})
def git(*args, data=None):
    run = subprocess.run(["git", "-C", checkout, *args], input=data, capture_output=True)
    if run.returncode != 0:
        sys.stderr.write(run.stderr.decode(errors="replace"))
        sys.exit(run.returncode)
    return run.stdout.decode().strip()
kinds, limits = ${JSON.stringify(visualEvidenceKinds)}, ${JSON.stringify(visualEvidenceLimits)}
signatures = {
    "png": lambda head: head.startswith(b"\x89PNG\r\n\x1a\n"),
    "jpg": lambda head: head.startswith(b"\xff\xd8\xff"),
    "jpeg": lambda head: head.startswith(b"\xff\xd8\xff"),
    "gif": lambda head: head[:6] in (b"GIF87a", b"GIF89a"),
    "webp": lambda head: head[:4] == b"RIFF" and head[8:12] == b"WEBP",
    "mp4": lambda head: head[4:8] == b"ftyp",
    "webm": lambda head: head.startswith(b"\x1a\x45\xdf\xa3"),
}
def refusal(name, path):
    if not re.fullmatch(r"${visualEvidenceName.source.slice(1, -1)}", name):
        return "NAME_NOT_ALLOWED"
    if not stat.S_ISREG(os.lstat(path).st_mode):
        return "NOT_A_FILE"
    extension = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if extension not in kinds:
        return "TYPE_NOT_ALLOWED"
    with open(path, "rb") as file:
        if not signatures[extension](file.read(16)):
            return "CONTENT_NOT_OF_TYPE"
    size = os.path.getsize(path)
    if size > limits["fileBytes"]:
        return "FILE_TOO_LARGE"
    if len(accepted) >= limits["files"]:
        return "TOO_MANY_FILES"
    if total + size > limits["roundBytes"]:
        return "ROUND_TOO_LARGE"
    return None
accepted, refused, entries, total = [], [], [], 0
names = sorted(os.listdir(directory)) if os.path.isdir(directory) else []
for name in names:
    path = os.path.join(directory, name)
    reason = refusal(name, path)
    if reason:
        refused.append({"file": name, "reason": reason})
    else:
        total += os.path.getsize(path)
        entries.append("100644 blob " + git("hash-object", "-w", "--", path) + "\t" + name + "\n")
        accepted.append({"file": name, "kind": kinds[name.rsplit(".", 1)[-1].lower()]})
commit = None
if entries:
    tree = git("mktree", data="".join(entries).encode())
    commit = git("commit-tree", tree, "-m", "Visual evidence")
    git("push", "--quiet", "--force", "--", remote, commit + ":" + ref)
sys.stdout.write(json.dumps({"commit": commit, "ref": ref, "accepted": accepted, "refused": refused}) + "\n")
`;

/** A value placed in the command: single-quoted. */
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
/** The exact evidence command of a publication activation (`directory` and `python` are the guest's unless a test names local ones). */
export const visualEvidenceCommand = (input: { checkout: string; remote: string; ref: string; directory?: string; python?: string }) =>
  `${input.python ?? '/usr/bin/python3'} -I -S -c ${quote(program)} ${[input.directory ?? visualEvidenceDirectory, input.checkout, input.remote, input.ref].map(quote).join(' ')}`;
