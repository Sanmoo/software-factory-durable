/**
 * Visual evidence (ADR 0021): the Builder of a publication activation publishes the files it left in `/artifacts/evidence/` as ONE orphan
 * commit pushed to a hidden ref of the product repository, `refs/factory/evidence/<work>/<head>`: not a branch, not cloned, no `on: push`.
 * It does so only through the exact command Control derives here, the same text the Builder Host push policy allows: a fixed Python
 * program carried INLINE in the command, so nothing the Builder can write stands for the program. The agent chooses neither the program
 * nor its parameters. Its answer is one JSON line: the commit (null when there was nothing to publish), the ref, and the accepted and
 * refused files, each refusal with its reason.
 */
const workPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const commitPattern = /^[0-9a-f]{40}$/;
/** The guest directory the Builder leaves its Visual evidence in. */
export const visualEvidenceDirectory = '/artifacts/evidence';
/** The hidden evidence ref of one Work at one published head; `null` when either is not an identity the Factory issues. */
export const visualEvidenceRef = (workId: string, head: string): string | null =>
  workPattern.test(workId) && commitPattern.test(head) ? `refs/factory/evidence/${workId}/${head}` : null;

// No single quote in it: it travels as ONE single-quoted word of the command, and every value reaches it as an argument.
const program = String.raw`
import json, os, re, stat, subprocess, sys
directory, checkout, remote, ref = sys.argv[1:5]
def git(*args, data=None):
    run = subprocess.run(["git", "-C", checkout, *args], input=data, capture_output=True)
    if run.returncode != 0:
        sys.stderr.write(run.stderr.decode(errors="replace"))
        sys.exit(run.returncode)
    return run.stdout.decode().strip()
accepted, refused, entries = [], [], []
names = sorted(os.listdir(directory)) if os.path.isdir(directory) else []
for name in names:
    path = os.path.join(directory, name)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", name):
        refused.append({"file": name, "reason": "NAME_NOT_ALLOWED"})
    elif not stat.S_ISREG(os.lstat(path).st_mode):
        refused.append({"file": name, "reason": "NOT_A_FILE"})
    else:
        entries.append("100644 blob " + git("hash-object", "-w", "--", path) + "\t" + name + "\n")
        accepted.append({"file": name})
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
