# Releasing

Both packages are published by the workflow `release.yml`: the client on npm since 1.0.0, the server on PyPI since 1.0.1.

## Once

This has been done. It is only needed again if the workflow is renamed or moves to another repository.

1. **npm:** a trusted publisher can only be added to a package that exists. Publish a first version by hand with
   `npm publish --provenance=false` from `packages/client`. Then add this repository, `release.yml` and the environment
   `npm` as a trusted publisher in the package settings, and allow `npm publish`. The entry expires unless something is
   published through it within two days.
2. **PyPI:** add a pending trusted publisher for the project `synclith`, this repository, `release.yml` and the environment
   `pypi`.
3. **GitHub:** the environments `npm` and `pypi` only accept the branch `main`. Anyone with write access can publish, so
   require a reviewer for both as soon as more people have it.

No tokens have to be stored.

## Every time

1. Set the same version in `packages/client/package.json`, `packages/server/pyproject.toml` and
   `packages/server/src/synclith/__init__.py`.
2. Update `CHANGELOG.md`.
3. Merge, and wait for CI.
4. Start the workflow _Release_, type the version, and choose the registries.

When the packages are out, the workflow tags the commit `v<version>` and creates a GitHub release with the text from
`CHANGELOG.md`. If only this last step fails, start the workflow again and choose `github`.

Both packages always have the same version, although they are only required to speak the same protocol version. A
change of the protocol requires a new major version.

## Checking the packages locally

```bash
npm run build:client && npm run check:package -w synclith && npm pack --dry-run -w synclith
```

```bash
cd packages/server && ../../.venv/bin/python -m build && ../../.venv/bin/twine check --strict dist/*
```
