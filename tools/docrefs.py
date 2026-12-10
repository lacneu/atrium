"""Keep reference documentation and implementation markers consistent.

A reference document declares elements in a Markdown table whose first cell is
an identifier written as a code span, `<repository>#<key>`. Source files point
back to an element with a comment holding the word docref, a colon and the same
identifier; files that cannot hold a comment are declared as anchors in the
configuration. This module checks both directions, regenerates the location cell
of every implemented element and writes a machine-readable index that other
repositories vendor as a pinned snapshot.

The module only uses the standard library so the file can be copied unchanged
into any repository. Normative description: 00-system/reference-documentation-standard.md.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final

CONFIG_NAME: Final = "docrefs.toml"
IDENTIFIER: Final = r"[a-z0-9][a-z0-9-]*#[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*"
MARKER: Final = re.compile(rf"docref:\s*({IDENTIFIER})")
DOC_REFERENCE: Final = re.compile(rf"`({IDENTIFIER})`")
DEFINITION_ROW: Final = re.compile(rf"^\|\s*`({IDENTIFIER})`\s*\|(.+)\|\s*$")
PLANNED: Final = frozenset({"prévu", "planned"})
ALWAYS_EXCLUDED: Final = frozenset({".git", ".venv", "__pycache__", "node_modules"})
MAX_BYTES: Final = 1_000_000
MINIMUM_CELLS: Final = 2


class DocrefsError(ValueError):
    """Report an unusable configuration or snapshot."""


@dataclass(frozen=True)
class Config:
    """Describe where one repository keeps its reference documentation."""

    repository: str
    doc_roots: tuple[str, ...]
    index: str
    upstream: str | None
    exclude: tuple[str, ...]
    anchors: dict[str, tuple[str, ...]]


@dataclass(frozen=True)
class Definition:
    """One documented element and the table row that declares it."""

    identifier: str
    title: str
    document: str
    line: int
    last_cell: str
    composed_of: tuple[str, ...]


@dataclass
class Scan:
    """Everything found in one repository."""

    definitions: list[Definition] = field(default_factory=list)
    references: list[tuple[str, str, int]] = field(default_factory=list)
    markers: dict[str, set[str]] = field(default_factory=dict)


def _strings(value: object, name: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        message = f"{CONFIG_NAME}: {name} must be a list of strings"
        raise DocrefsError(message)
    return tuple(item.strip("/") for item in value)


def load_config(root: Path) -> Config:
    """Read and validate the repository configuration."""
    path = root / CONFIG_NAME
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        message = f"Unable to load {CONFIG_NAME}: {exc}"
        raise DocrefsError(message) from exc
    repository = data.get("repository")
    index = data.get("index")
    upstream = data.get("upstream")
    if not isinstance(repository, str) or not isinstance(index, str):
        message = f"{CONFIG_NAME}: repository and index must be strings"
        raise DocrefsError(message)
    if upstream is not None and not isinstance(upstream, str):
        message = f"{CONFIG_NAME}: upstream must be a string"
        raise DocrefsError(message)
    anchors = data.get("anchors", {})
    if not isinstance(anchors, dict):
        message = f"{CONFIG_NAME}: anchors must be a table"
        raise DocrefsError(message)
    doc_roots = _strings(data.get("doc_roots"), "doc_roots")
    if not doc_roots:
        message = f"{CONFIG_NAME}: doc_roots must not be empty"
        raise DocrefsError(message)
    return Config(
        repository=repository,
        doc_roots=doc_roots,
        index=index.strip("/"),
        upstream=upstream.strip("/") if upstream is not None else None,
        exclude=_strings(data.get("exclude", []), "exclude"),
        anchors={key: _strings(value, f"anchors.{key}") for key, value in anchors.items()},
    )


def _within(relative: str, prefixes: tuple[str, ...]) -> bool:
    return any(
        prefix in {".", relative} or relative.startswith(f"{prefix}/") for prefix in prefixes
    )


def repository_files(root: Path, config: Config) -> list[str]:
    """List candidate text files as sorted POSIX paths relative to the root."""
    skipped = (*config.exclude, config.index, CONFIG_NAME)
    if config.upstream is not None:
        skipped = (*skipped, config.upstream)
    found: list[str] = []
    for directory, names, files in os.walk(root):
        base = Path(directory).relative_to(root)
        names[:] = sorted(
            name
            for name in names
            if name not in ALWAYS_EXCLUDED and not _within((base / name).as_posix(), skipped)
        )
        found.extend(
            relative
            for relative in ((base / name).as_posix() for name in files)
            if not _within(relative, skipped)
        )
    return sorted(found)


def read_text(path: Path) -> str | None:
    """Return file content, or None for large or non-UTF-8 files."""
    if path.stat().st_size > MAX_BYTES:
        return None
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return None


def _scan_document(config: Config, relative: str, content: str, scan: Scan) -> None:
    for number, line in enumerate(content.splitlines(), start=1):
        row = DEFINITION_ROW.match(line)
        if row is not None and row.group(1).split("#")[0] == config.repository:
            cells = [cell.strip() for cell in row.group(2).split("|")]
            composed = tuple(DOC_REFERENCE.findall(row.group(2)))
            scan.definitions.append(
                Definition(
                    identifier=row.group(1),
                    title=cells[0],
                    document=relative,
                    line=number,
                    last_cell=cells[-1] if len(cells) >= MINIMUM_CELLS else "",
                    composed_of=composed,
                ),
            )
            scan.references.extend((item, relative, number) for item in composed)
            continue
        scan.references.extend((item, relative, number) for item in DOC_REFERENCE.findall(line))


def scan_repository(root: Path, config: Config) -> Scan:
    """Collect definitions, documentation references and code markers."""
    scan = Scan()
    for identifier, paths in config.anchors.items():
        scan.markers.setdefault(identifier, set()).update(paths)
    for relative in repository_files(root, config):
        content = read_text(root / relative)
        if content is None:
            continue
        if relative.endswith(".md") and _within(relative, config.doc_roots):
            _scan_document(config, relative, content, scan)
            continue
        for identifier in MARKER.findall(content):
            scan.markers.setdefault(identifier, set()).add(relative)
    return scan


def load_upstream(root: Path, config: Config) -> dict[str, set[str]]:
    """Load the pinned element indexes of the other repositories."""
    known: dict[str, set[str]] = {}
    if config.upstream is None:
        return known
    for path in sorted((root / config.upstream).glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            repository = data["repository"]
            identifiers = {element["id"] for element in data["elements"]}
        except (OSError, ValueError, KeyError, TypeError) as exc:
            message = f"Invalid snapshot {path.relative_to(root).as_posix()}: {exc!r}"
            raise DocrefsError(message) from exc
        if not isinstance(repository, str) or path.stem != repository:
            message = f"Snapshot {path.name} must describe repository {path.stem}"
            raise DocrefsError(message)
        known[repository] = identifiers
    return known


def location_cell(paths: set[str]) -> str:
    """Render the generated location cell of an implemented element."""
    return ", ".join(f"`{path}`" for path in sorted(paths))


def element_status(definition: Definition, scan: Scan) -> str:
    """Classify one element as implemented, composed, planned or orphan."""
    if definition.identifier in scan.markers:
        return "implemented"
    if definition.composed_of:
        return "composed"
    if definition.last_cell in PLANNED:
        return "planned"
    return "orphan"


def build_index(config: Config, scan: Scan) -> str:
    """Serialize the deterministic element index."""
    elements = [
        {
            "id": definition.identifier,
            "title": definition.title,
            "document": definition.document,
            "status": element_status(definition, scan),
            "locations": sorted(scan.markers.get(definition.identifier, set())),
            "composed_of": list(definition.composed_of),
        }
        for definition in sorted(scan.definitions, key=lambda item: item.identifier)
    ]
    payload = {"schema": 1, "repository": config.repository, "elements": elements}
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def _resolution_errors(config: Config, scan: Scan, upstream: dict[str, set[str]]) -> list[str]:
    defined = {definition.identifier for definition in scan.definitions}
    errors: list[str] = []
    for identifier, document, line in scan.references:
        repository = identifier.split("#")[0]
        if repository == config.repository and identifier not in defined:
            errors.append(f"{document}:{line}: unknown element {identifier}")
        if repository in upstream and identifier not in upstream[repository]:
            errors.append(f"{document}:{line}: {identifier} is absent from the pinned snapshot")
    for identifier, paths in scan.markers.items():
        repository = identifier.split("#")[0]
        where = ", ".join(sorted(paths))
        if repository == config.repository:
            if identifier not in defined:
                errors.append(f"{where}: marker {identifier} has no documented element")
        elif repository not in upstream:
            errors.append(f"{where}: marker {identifier} names an unknown repository")
        elif identifier not in upstream[repository]:
            errors.append(f"{where}: marker {identifier} is absent from the pinned snapshot")
    return errors


def check(root: Path) -> list[str]:
    """Return every inconsistency between documentation, code and the index."""
    config = load_config(root)
    scan = scan_repository(root, config)
    errors = _resolution_errors(config, scan, load_upstream(root, config))
    errors.extend(
        f"{CONFIG_NAME}: anchor {identifier} names a missing file {path}"
        for identifier, paths in config.anchors.items()
        for path in paths
        if not (root / path).is_file()
    )
    seen: dict[str, Definition] = {}
    for definition in scan.definitions:
        place = f"{definition.document}:{definition.line}"
        if definition.identifier in seen:
            first = seen[definition.identifier]
            errors.append(
                f"{place}: {definition.identifier} is already defined in "
                f"{first.document}:{first.line}",
            )
            continue
        seen[definition.identifier] = definition
        status = element_status(definition, scan)
        if status == "orphan":
            errors.append(
                f"{place}: {definition.identifier} has no marker, no component and is not planned",
            )
        expected = location_cell(scan.markers.get(definition.identifier, set()))
        if status == "implemented" and definition.last_cell != expected:
            errors.append(f"{place}: locations are stale, run the sync command")
    index = root / config.index
    if not index.is_file() or index.read_text(encoding="utf-8") != build_index(config, scan):
        errors.append(f"{config.index}: index is stale, run the sync command")
    return sorted(errors)


def sync(root: Path) -> list[str]:
    """Rewrite generated location cells and the index; return changed files."""
    config = load_config(root)
    scan = scan_repository(root, config)
    changed: list[str] = []
    for document in sorted({definition.document for definition in scan.definitions}):
        path = root / document
        lines = path.read_text(encoding="utf-8").split("\n")
        updated = list(lines)
        for definition in scan.definitions:
            if definition.document != document or definition.identifier not in scan.markers:
                continue
            cells = lines[definition.line - 1].rstrip().removesuffix("|").split("|")
            cells[-1] = f" {location_cell(scan.markers[definition.identifier])} "
            updated[definition.line - 1] = "|".join(cells) + "|"
        if updated != lines:
            path.write_text("\n".join(updated), encoding="utf-8")
            changed.append(document)
    rescanned = scan_repository(root, config)
    index = root / config.index
    content = build_index(config, rescanned)
    if not index.is_file() or index.read_text(encoding="utf-8") != content:
        index.parent.mkdir(parents=True, exist_ok=True)
        index.write_text(content, encoding="utf-8")
        changed.append(config.index)
    return changed


def repository_findings(root: Path) -> list[str]:
    """Return prefixed findings for a host validator; a missing configuration is not an error."""
    if not (root / CONFIG_NAME).is_file():
        return []
    try:
        return [f"docrefs: {finding}" for finding in check(root)]
    except DocrefsError as exc:
        return [f"docrefs: {exc}"]


def main(arguments: list[str] | None = None) -> int:
    """Run the check or sync command and return a CI-compatible status."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check", "sync"))
    parser.add_argument("--root", type=Path, default=Path.cwd())
    options = parser.parse_args(arguments)
    root = options.root.resolve()
    try:
        findings = check(root) if options.command == "check" else sync(root)
    except DocrefsError as exc:
        print(exc)
        return 2
    for finding in findings:
        print(finding)
    return 1 if findings and options.command == "check" else 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
