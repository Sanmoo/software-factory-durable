/** The Painel's only static file, served at `/style.css`. */
export const stylesheet = `:root{--bg:#fafaf9;--fg:#1c1917;--mut:#78716c;--line:#e7e5e4;--panel:#fff;--good:#15803d;--goodbg:#dcfce7;--wait:#1d4ed8;--waitbg:#dbeafe;--warn:#a16207;--warnbg:#fef9c3;--bad:#b91c1c;--badbg:#fee2e2;--run:#7e22ce;--runbg:#f3e8ff}
@media(prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#e7e5e4;--mut:#a8a29e;--line:#44403c;--panel:#292524;--good:#86efac;--goodbg:#14532d;--wait:#93c5fd;--waitbg:#1e3a8a;--warn:#fde047;--warnbg:#713f12;--bad:#fca5a5;--badbg:#7f1d1d;--run:#d8b4fe;--runbg:#581c87}}
*{box-sizing:border-box}body{margin:0 0 3rem;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
a{color:inherit}code,pre{font:12px/1.5 ui-monospace,monospace}h1{font-size:1.35rem;margin:.8rem 0}h2{font-size:1rem;margin:1.4rem 0 .5rem}
main{padding:0 1.25rem;max-width:1400px}small{color:var(--mut)}
.strip{position:sticky;top:0;display:flex;flex-wrap:wrap;gap:1.2rem;align-items:center;padding:.55rem 1.25rem;background:var(--fg);color:var(--bg)}.strip .brand{font-weight:700;text-decoration:none}
.fresh{padding:.45rem 1.25rem;border-bottom:1px solid var(--line);font-size:13px}.fresh.warn{background:var(--warnbg);color:var(--warn)}.fresh.bad{background:var(--badbg);color:var(--bad)}
.stale main,.stale .strip{opacity:.55}
.chip{display:inline-block;padding:0 .45rem;border-radius:99px;font-size:12px;white-space:nowrap;border:1px solid var(--line);color:var(--mut)}
.good{color:var(--good)}.wait{color:var(--wait)}.warn{color:var(--warn)}.bad{color:var(--bad)}.run{color:var(--run)}
.chip.good{background:var(--goodbg);border-color:transparent}.chip.wait{background:var(--waitbg);border-color:transparent}.chip.warn{background:var(--warnbg);border-color:transparent}.chip.bad{background:var(--badbg);border-color:transparent}.chip.run{background:var(--runbg);border-color:transparent}
.t{border-collapse:collapse;width:100%;background:var(--panel);border:1px solid var(--line)}.t th,.t td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid var(--line);vertical-align:top}.t thead th{font-size:12px;color:var(--mut);font-weight:600}.t tfoot td{font-weight:600}.r{text-align:right!important}
.note{color:var(--mut);margin:.6rem 0}.note.warn{color:var(--warn)}.note.bad{color:var(--bad)}.note.big{font-size:1.1rem;margin:3rem 0}
.kv{display:grid;grid-template-columns:9rem 1fr;gap:.25rem .75rem;margin:.5rem 0}.kv dt{color:var(--mut)}.kv dd{margin:0}
.pager{margin:.6rem 0;color:var(--mut)}.pager .off{opacity:.45}
`;
