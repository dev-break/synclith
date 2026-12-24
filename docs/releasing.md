# Releasing

All packages are published by the workflow `release.yml`, with the same version:

| Package            | Registry | Directory              | Published since |
| ------------------ | -------- | ---------------------- | --------------- |
| `synclith`         | npm      | `packages/client`      | 1.0.0           |
| `@synclith/vue`    | npm      | `packages/vue`         | 1.1.0           |
| `@synclith/react`  | npm      | `packages/react`       | 1.1.0           |
| `@synclith/server` | npm      | `packages/server-node` | 1.1.0           |
| `synclith`         | PyPI     | `packages/server`      | 1.0.1           |

## Once

For `synclith` on npm and PyPI, this has been done. It is only needed again if the workflow is renamed or moves to another
repository.

1. **npm:** a trusted publisher can only be added to a package that exists, see [below](#new-packages-on-npm).
2. **PyPI:** add a pending trusted publisher for the project `synclith`, this repository, `release.yml` and the environment
   `pypi`.
3. **GitHub:** the environments `npm` and `pypi` only accept the branch `main`. Anyone with write access can publish, so
   require a reviewer for both as soon as more people have it.

No tokens have to be stored.

### New packages on npm

The workflow can only publish a package that exists and trusts it. This is how a new one gets there:

1. Publish it by hand once. Replace "Unreleased" in `CHANGELOG.md` with the date, run `node scripts/versions.mjs <version>`, merge
   that, check out the merged commit, and sign in with `npm login`. Look at what is going to happen, then do it:

   ```bash
   npm ci --ignore-scripts && npm run build:packages && npm run check:packages && npm run check:install
   ```

   ```bash
   node scripts/publish.mjs --provenance=false --dry-run
   ```

   ```bash
   node scripts/publish.mjs --provenance=false
   ```

   It publishes every package whose version is missing. These have no signed provenance, which only the workflow can give them.

2. Start the workflow with the registry `pypi`. It publishes the package for Python, tags the commit and creates the release.
3. Right before the **next** release, let the package trust the workflow. Not earlier: npm forgets an entry unless something is
   published through it within two days. This asks for the second factor, and needs npm 11.15 or later:

   ```bash
   npm trust github @synclith/<name> --file release.yml --repo dev-break/synclith --env npm --allow-publish
   ```

   `npm trust list @synclith/<name>` shows the result.

`@synclith/vue`, `@synclith/react` and `@synclith/server` have been published by hand as 1.1.0. Their third step belongs to 1.2.0.

## Every time

1. Set the version of all packages, and of what they need from each other:

   ```bash
   node scripts/versions.mjs 1.2.0 && npm install
   ```

2. Update `CHANGELOG.md` with the date, and run the script once more to copy it into the packages. `npm run check:versions` tells whether
   everything fits together. CI checks it as well.
3. Merge, and wait for CI.
4. Start the workflow _Release_, type the version, and choose the registries.

npm examines new versions before it hands them out, which can take several minutes. The workflow waits until every package can be
downloaded, and makes sure that those it has published have a signed provenance. It proves which commit and which workflow a package
comes from. Users can check it with `npm audit signatures`.

When the packages are out, the workflow tags the commit `v<version>` and creates a GitHub release with the text from
`CHANGELOG.md`. If anything fails, start the workflow again with the same choice: it continues with what is missing.

A version such as `2.0.0-beta.1` is published on npm with the tag `next`, so that nobody gets it by accident.

All packages have the same version, although clients and servers are only required to speak the same version of the protocol.
A change of the protocol requires a new major version.

The website shows the documentation of `main` as soon as it is merged. Publish soon after merging, so that it does not
describe packages nobody can install.

## Checking the packages locally

```bash
npm run build:packages && npm run check:packages && npm run check:install
```

`check:install` installs the packages into an empty project, as users do, checks their types, and loads them.

```bash
cd packages/server && ../../.venv/bin/python -m build && ../../.venv/bin/twine check --strict dist/*
```
