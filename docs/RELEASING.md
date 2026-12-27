# Releasing Tab Nap

Signing needs the maintainer's addons.mozilla.org account, so these steps are run by the maintainer, on their own computer. Never paste the API keys into an issue, a chat or a file in this repository.

## Once

1. Create or sign in to an account at <https://addons.mozilla.org>, and turn on two-factor authentication.
2. At <https://addons.mozilla.org/developers/addon/api/key/>, accept the developer agreement and generate credentials. Keep the **JWT issuer** and **JWT secret** in a password manager.

## Each release

1. **Start from the exact commit to be released.** The version in `extension/manifest.json` must be one that has never been uploaded: a number can be signed only once.

   ```bash
   git switch main && git pull
   git status --short        # must print nothing
   npm ci
   npm test && npm run lint && npm run build
   ```

   Check on GitHub that the *CI* and end-to-end checks are green for this commit.

2. **Sign it.** `read -s` keeps the keys out of your shell history.

   ```bash
   read -r -s WEB_EXT_API_KEY       # paste the JWT issuer, press Enter
   read -r -s WEB_EXT_API_SECRET    # paste the JWT secret, press Enter
   export WEB_EXT_API_KEY WEB_EXT_API_SECRET
   npm run sign
   unset WEB_EXT_API_KEY WEB_EXT_API_SECRET
   ```

   The signed `.xpi` lands in `web-ext-artifacts/`. Signing an unlisted add-on usually takes minutes. If the command gives up waiting, do not upload again: download the file from *My Add-ons* in the Developer Hub once it is approved.

3. **Check that it is what was tested.**

   ```bash
   npm run verify-signed -- web-ext-artifacts/<the file>.xpi
   ```

   It must say that the file holds exactly the extension files of this commit, plus the signature. If it lists differences, do not release it.

4. **Try it.** In Firefox, open `about:addons`, choose *Install Add-on From File…* from the gear menu, and pick the `.xpi`. Restart Firefox and check that Tab Nap is still there.

5. **Publish.** Tag the commit, then create the GitHub release for that tag with the changelog section as its text, and attach the `.xpi`.

   ```bash
   git tag -a v<version> -m "Tab Nap <version>"
   git push origin v<version>
   sha256sum web-ext-artifacts/<the file>.xpi    # put this in the release text
   ```
