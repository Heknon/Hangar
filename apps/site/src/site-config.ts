/**
 * The values on the public site that are the owner's to decide. Change them here and rebuild; tests check that
 * what they name exists in the repository.
 */

/** The product's name, wherever the site's own copy says it (the docs' Markdown says it in its own words). */
export const BRAND = "Hangar";
/** The CLI's name, as typed. The terminals show what the recording captured (fixtures/demo.json). */
export const CLI = "hangar";

/** The repository the site links to, and the directory a clone of it makes. */
export const REPO_URL = "https://github.com/Heknon/Hangar";
const REPO_DIR = REPO_URL.split("/").at(-1)!;

/**
 * The one-line install command in the landing page's hero and closing section. Today it builds from source (the
 * `build:local` script builds the environment bundle and the CLI). When a release installer is hosted, replace it
 * with that line, e.g. `curl -fsSL https://<domain>/install.sh | sh`.
 */
export const INSTALL_COMMAND = `git clone ${REPO_URL} && cd ${REPO_DIR} && bun install && bun run build:local`;

/**
 * What to run once the install command has finished, from the checkout, shown under it in the closing section:
 * `build:local` also writes this machine's CLI as apps/cli/dist/hangar, on any platform.
 */
export const LOCAL_CLI = `apps/cli/dist/${CLI}`;
export const FIRST_RUN_COMMAND = `${LOCAL_CLI} server start --local`;

/** What the install command needs on the machine. */
export const INSTALL_NEEDS = "Bun 1.4.4 or later and Docker";
