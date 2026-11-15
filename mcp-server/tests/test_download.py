"""The web app's "Download for Obsidian" as a tool: the same zip the app downloads, saved
to a new file on this computer, never over another file."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

import pytest
from fastmcp.exceptions import ToolError

from support import OTHER, App, fixture



@pytest.fixture
def app() -> App:
    app = App()
    app.edge.seed("example", fixture("example"))
    app.edge.seed("kmeans-in-production", fixture("kmeans-in-production"))
    app.edge.seed("theirs", fixture("example"), owner=OTHER, visibility="public")
    return app


def test_the_zip_is_the_one_the_app_downloads_saved_under_the_apps_name(app, tmp_path):
    saved = app.call("download_for_obsidian", folder=str(tmp_path))
    path = Path(saved["path"])
    assert path.parent == tmp_path.resolve() and path.name.startswith("graph-notes-") and path.suffix == ".zip"
    assert saved["graphs"] == ["example", "kmeans-in-production"]  # the person's own, never someone else's
    assert saved["bytes"] == path.stat().st_size and "Open folder as vault" in saved["next"]
    served = app.edge.as_user("GET", "/export")
    assert path.read_bytes() == served  # byte for byte what the app's route answers
    names = zipfile.ZipFile(io.BytesIO(served)).namelist()
    assert "graph-notes/README.md" in names and "graph-notes/example.canvas" in names
    assert [r[:2] for r in app.edge.requests[-1:]] == [("GET", "https://graph.test/graph/api/export")]


def test_a_second_download_never_overwrites_the_first(app, tmp_path):
    first = Path(app.call("download_for_obsidian", folder=str(tmp_path))["path"])
    first.write_bytes(b"the person's own file")
    second = Path(app.call("download_for_obsidian", folder=str(tmp_path))["path"])
    third = Path(app.call("download_for_obsidian", folder=str(tmp_path))["path"])
    assert first.read_bytes() == b"the person's own file"
    assert (second.name, third.name) == (first.stem + " (1).zip", first.stem + " (2).zip")


def test_a_folder_that_is_not_there_is_refused_before_anything_is_fetched(app, tmp_path):
    sent = len(app.edge.requests)
    with pytest.raises(ToolError, match="is not a folder on this computer"):
        app.call("download_for_obsidian", folder=str(tmp_path / "missing"))
    (tmp_path / "a-file").write_text("x")
    with pytest.raises(ToolError, match="is not a folder"):
        app.call("download_for_obsidian", folder=str(tmp_path / "a-file"))
    assert len(app.edge.requests) == sent


def test_trashed_graphs_are_not_in_it(app, tmp_path):
    app.call("trash_graph", slug="example")
    assert app.call("download_for_obsidian", folder=str(tmp_path))["graphs"] == ["kmeans-in-production"]


def test_without_a_folder_it_goes_to_the_downloads_folder(app, tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    (tmp_path / "Downloads").mkdir()
    saved = Path(app.call("download_for_obsidian")["path"])
    assert saved.parent == (tmp_path / "Downloads").resolve()
