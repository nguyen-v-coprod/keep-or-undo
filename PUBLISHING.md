# Publishing

The extension ID is `nguyen-v.agent-change-review`. It is published to two stores:

- **VS Code Marketplace**: what VS Code searches.
- **Open VSX**: what Cursor, Windsurf, VSCodium and other VS Code-based editors search.

## One-time setup

1. **Marketplace publisher**
   - Sign in at <https://marketplace.visualstudio.com/manage> with a Microsoft account and create the publisher `nguyen-v`.
   - At <https://dev.azure.com>, open *User settings → Personal access tokens* and create a token with *Organization: All accessible organizations* and *Scopes: Custom defined → Marketplace → Manage*.
   - Log in, pasting the token when asked:

     ```sh
     npx @vscode/vsce login nguyen-v
     ```

2. **Open VSX**
   - Sign in at <https://open-vsx.org> with GitHub and accept the Eclipse publisher agreement (in your profile).
   - Create an access token under *Settings → Access Tokens*.
   - Claim the namespace (once):

     ```sh
     npx ovsx create-namespace nguyen-v -p <open-vsx-token>
     ```

3. **GitHub**: push this repository to <https://github.com/nguyen-v-coprod/agent-change-review> (public). The store page links to it, and relative links in the README resolve against it.

Turn on two-factor sign-in for the Microsoft, GitHub and Eclipse accounts. Anyone holding a token can ship an update to every user, and this extension edits their agent settings. Never commit a token.

## Each release

1. Bump `version` in `package.json` and add a section to `changelog.md`.
2. Test, then package with the official tool (it reads `.vscodeignore`):

   ```sh
   node test/run.js
   npx @vscode/vsce package --no-dependencies
   ```

3. Try the `.vsix` in a clean profile before publishing:

   ```sh
   code --user-data-dir /tmp/acr-try --extensions-dir /tmp/acr-try-ext --install-extension agent-change-review-<version>.vsix
   ```

4. Publish the same file to both stores:

   ```sh
   npx @vscode/vsce publish --packagePath agent-change-review-<version>.vsix
   npx ovsx publish agent-change-review-<version>.vsix -p <open-vsx-token>
   ```

5. Tag the release, e.g. `git tag v<version> && git push --tags`, and attach the `.vsix` to a GitHub release for people who install by hand.

The Marketplace scans each upload, which usually takes a few minutes. Users then get the update automatically.

`node scripts/package.js` builds an equivalent `.vsix` without downloading anything from npm. Use it for local testing.
