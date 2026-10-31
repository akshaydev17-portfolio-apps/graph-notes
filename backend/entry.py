"""Worker entrypoint shim, at the project root for the same reason as quiz-app's.

wrangler treats the ``main`` module's directory as the module root. With the shim
here, ``graph_notes/`` is attached as a real package and its relative imports
resolve.
"""

from graph_notes.entry import Default  # noqa: F401  (re-exported for the runtime)
