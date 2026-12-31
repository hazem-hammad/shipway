/**
 * Deploy commands for python projects. Kept in its own dependency-free module, like `node.ts`, so
 * the server defaults and the New Project form can import the same strings.
 */

/** Each release has packages of its own, so going back to an older release also goes back to its packages. */
export const VENV_BIN = '.venv/bin';

/** `installCmd`. The start command runs from the same packages, so `gunicorn` (or another server) must be among them. */
export const PYTHON_INSTALL_CMD = 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt';

/** `buildCmd`. Does nothing for an app without a `manage.py`, so for one that is not Django. */
export const PYTHON_BUILD_CMD =
  'if [ -f manage.py ]; then python manage.py collectstatic --noinput && python manage.py migrate --noinput; fi';

/** `startCmd`. `config` is the folder that holds `wsgi.py`, and is different in each project. */
export const PYTHON_START_CMD = 'gunicorn config.wsgi --bind 127.0.0.1:$PORT --workers 2';

/** Django keeps what people upload in `media`. */
export const PYTHON_MEDIA_DIR = 'media';
export const PYTHON_SHARED_PATHS = [PYTHON_MEDIA_DIR, 'uploads'];

/** `command`, run from a release, with the release's own packages first on the PATH. */
export function inVenv(command: string): string {
  return `export PATH="$PWD/${VENV_BIN}:$PATH"\n${command}`;
}
