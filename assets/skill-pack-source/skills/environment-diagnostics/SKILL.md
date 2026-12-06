---
name: environment-diagnostics
description: "Diagnosing the Factory Sandbox and the repository's declared environment (any base distro, its own Docker daemon, mediated HTTPS). Use when a build, test, package or container step fails in the sandbox."
---

<!-- Factory-own skill (no upstream). -->

The Builder runs in a Factory Sandbox: the environment the repository declares, its own Docker daemon (socket only inside the Sandbox),
public HTTPS mediated by the Factory (a per-boot CA is installed in the trust store), no inbound access, no SSH, no host or private
networks. Your Work's files are `/workspace` (checkout in `/workspace/checkout`) and `/artifacts`; nothing else persists for the Work
except the Sandbox disk.

**The repository's declared environment is ready when you start.** Every repository declares the environment of its Works under
`.factory/`; the Factory prepared this Sandbox with it before you started, so nothing in it needs installing. Never reinstall, upgrade,
downgrade, remove or replace a declared package, version, runtime or image, and never swap the declared stack or its versions for another
one (another JDK, a container image instead of the declared runtime): if the declared environment is what blocks a gate, report it as a
blocker with the evidence.

Diagnose before changing anything:

- Base and packages: `cat /etc/os-release` names the base distro and so its package manager; query it to confirm what is installed.
  Install an EXTRA with the package manager of the environment's base only when the Ticket's build needs something the environment does
  not provide, and record it (package, exact version, and why) in your final message.
- Runtimes: `java -version`, `mvn -v`, `node -v`, `npm -v`, `python3 -V` or the version command of the declared runtime; caches such as
  `~/.m2`, `~/.gradle` and `~/.npm` persist across boots.
- Docker/Testcontainers: `docker info` shows the daemon and its storage driver; containers cannot reach public networks by NAT; published
  ports work through the userland proxy. Use `docker ps`, `docker logs <id>`; clean up only your own containers.
- TLS: never disable verification (`-k`, `--insecure`, `NODE_TLS_REJECT_UNAUTHORIZED=0`); the trust store already trusts the mediation
  CA; containers need it explicitly when they make HTTPS calls.
- Disk/memory: `df -h /`, `free -m`. Report resource exhaustion instead of deleting things you do not own.
- Timeouts: builds and tests (`./gradlew test`, `mvn verify`, `npm ci`) take minutes, far more on the first run that downloads the
  dependencies and the Gradle/Maven distribution. Give them a generous `bash` `timeout` (for example `timeout: 1800` seconds), never a
  short one such as 120: a command that exceeds its timeout ends the activation, because the Factory cannot confirm that it stopped.
- Large files: `edit` changes only plain UTF-8 text files of at most 8192 bytes and `write` accepts at most 8192 characters; change a
  larger file with `bash` (an in-place `sed` patch, or a heredoc written in parts, each command under 16 KiB).

Record every diagnostic command and its result in your final message.
