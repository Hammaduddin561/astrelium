# Astrelium

This repository holds two separate products. Do not mix their code, commands, or folders.

## VS Code extension

Path: `extension/`

The Astrelium chat extension for VS Code and Cursor. Source lives in `extension/src/`.

```bash
cd extension
npm install
npm run compile
```

Then open the `extension` folder and run **Run Extension** from the debug panel.

## Desktop IDE

Path: `ide/`

The standalone desktop IDE (`ide/apps/astrelium-ui` and `ide/apps/desktop`) plus shared core (`ide/packages/core`). Launch steps are in `ide/LAUNCH.md`.

```bash
cd ide/apps/astrelium-ui
pnpm install
pnpm dev
```

`AUTH_SETUP.md` covers sign-in for both products.
