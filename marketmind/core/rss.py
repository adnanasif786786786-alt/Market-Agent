"""Safe RSS 2.0 / Atom / RDF parser (entity expansion and network access disabled)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from lxml import etree

_PARSER = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False, recover=True)
ATOM = "{http://www.w3.org/2005/Atom}"
DC = "{http://purl.org/dc/elements/1.1/}"
RSS1 = "{http://purl.org/rss/1.0/}"


@dataclass
class FeedEntry:
    title: str
    link: str
    published: datetime | None
    summary: str
    guid: str | None = None


def _text(el, path: str) -> str:
    found = el.find(path)
    return (found.text or "").strip() if found is not None and found.text else ""


def parse_date(s: str) -> datetime | None:
    s = (s or "").strip()
    if not s:
        return None
    try:
        dt = parsedate_to_datetime(s)
    except (TypeError, ValueError, IndexError):
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)  # documented assumption: naive feed dates treated as UTC
    return dt.astimezone(timezone.utc)


def parse_feed(content: bytes) -> list[FeedEntry]:
    if not content or not content.strip():
        return []
    root = etree.fromstring(content, parser=_PARSER)
    if root is None:
        raise ValueError("unparseable feed")
    entries: list[FeedEntry] = []
    if root.tag == f"{ATOM}feed":
        for e in root.findall(f"{ATOM}entry"):
            link = ""
            for ln in e.findall(f"{ATOM}link"):
                if ln.get("rel", "alternate") == "alternate":
                    link = ln.get("href", "")
                    break
            entries.append(FeedEntry(_text(e, f"{ATOM}title"), link,
                                     parse_date(_text(e, f"{ATOM}published") or _text(e, f"{ATOM}updated")),
                                     _text(e, f"{ATOM}summary") or _text(e, f"{ATOM}content"), _text(e, f"{ATOM}id") or None))
        return entries
    items = root.findall("./channel/item") or root.findall(f"{RSS1}item") or root.findall(".//item")
    for it in items:
        title = _text(it, "title") or _text(it, f"{RSS1}title")
        link = _text(it, "link") or _text(it, f"{RSS1}link")
        date = _text(it, "pubDate") or _text(it, f"{DC}date")
        desc = _text(it, "description") or _text(it, f"{RSS1}description")
        entries.append(FeedEntry(title, link, parse_date(date), desc, _text(it, "guid") or None))
    return entries
