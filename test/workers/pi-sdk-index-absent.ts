// TEST ONLY, loaded with `--import`: the main file of the installed Pi package (what `#factory-pi` resolves to) is absent for this process,
// as if it were not installed. Its other modules stay reachable. The installed package on disk is shared by every test and is never touched.
import { registerHooks } from 'node:module';

const index = /\/@earendil-works\/pi-coding-agent\/dist\/index\.js$/;
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return index.test(resolved.url) ? { ...resolved, url: resolved.url.replace(index, '/@earendil-works/pi-coding-agent/dist/absent-index.js') } : resolved;
  },
});
