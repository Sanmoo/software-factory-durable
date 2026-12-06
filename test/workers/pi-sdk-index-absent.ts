// TEST ONLY, loaded with `--import`: the main file of the staged pi SDK (what `#factory-pi` resolves to) is absent for this process, as
// if it had not been staged. Its subpaths stay reachable. The staged SDK on disk is shared by every test and is never touched.
import { registerHooks } from 'node:module';

const index = /\/factory-development-sdk-v3\/sdk\/dist\/index\.js$/;
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return index.test(resolved.url) ? { ...resolved, url: resolved.url.replace(index, '/factory-development-sdk-v3/sdk/dist/absent-index.js') } : resolved;
  },
});
