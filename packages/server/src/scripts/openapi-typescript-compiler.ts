/**
 * Preload for the openapi-typescript child of generate-api-types.ts.
 *
 * openapi-typescript builds its output with the TypeScript compiler API, which it
 * imports by the package name `typescript`. The workspace pins `typescript` to 7,
 * and that package has no compiler API. The API lives in the `typescript-5` alias
 * (the root package.json). Bun cannot override a peer dependency for one package,
 * so this plugin points the imports of openapi-typescript at the alias as they load.
 */
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';

const COMPILER_API = JSON.stringify(Bun.resolveSync('typescript-5', import.meta.dir));

plugin({
  name: 'openapi-typescript-compiler-api',
  setup(build) {
    build.onLoad({ filter: /[\\/]openapi-typescript[\\/]dist[\\/].*\.mjs$/ }, args => ({
      contents: readFileSync(args.path, 'utf8').replace(
        /\bfrom (['"])typescript\1/g,
        `from ${COMPILER_API}`
      ),
      loader: 'js',
    }));
  },
});
